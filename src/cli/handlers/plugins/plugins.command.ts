import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { REGISTRY } from "../../../api/index.js";
import { registryWrite } from "../../../api/registry.js";
import { Plugins, settingsBase } from "../../../compose.js";
import { cliUserConfig } from "../../../core/config.js";
import { cliIdentity } from "../../../core/local-cli.js";
import { storeSql } from "../../../impl/store/sql/store-sql.js";
import { type ImportOutcome, SkillRefsStore, foundLine, importLine, storeFound } from "../../../import/import-plugins.js";
import { type Found, IMPORT_KINDS, IMPORT_SOURCES, type ImportKind, type ImportSource, type ScanResult, scanFolder, scanUserConfigs } from "../../../import/scan.js";
import type { Loaded } from "../../../load-config.js";
import { createPlugin } from "../../../plugins.js";
import { gatedImport } from "../../../skill-evals.js";
import { capabilitySources } from "../../../ui/capabilities-api.js";
import { PLUGIN_KINDS, type PluginKind, pluginLines, pluginRows } from "../../../ui/plugins-api.js";
import { MAX_ITEMS, PAGE_KINDS, PAGE_SOURCES, PLUGINS_IMPORT_PATH, keyOf } from "../../../ui/plugins-import-api.js";
import type { ServerDeps } from "../../../ui/server.js";
import { Withholder } from "../../../ui/withhold.js";
import { type CommandContext, defineCommand } from "../../command.js";
import { cliEnvironment } from "../../support.js";

// `factory plugins list [--kind mcp|skill|tool]` (design 09-dashboard-app, 2026-11-15): the Plugins page's rows,
// built by the same builder as GET /api/v1/plugins (pluginRows). "Plugins" are what the agents can use, not the
// factory's implementation plugins. Approve and revoke stay `factory pack approve|revoke` (decision 3).
// `factory plugins import` stores what Claude Code and Codex use (skills, commands and MCP servers) as pointers. The
// items of the page's sources and kinds (claude and codex; skill and mcp_server) go through the declared capability
// plugins.import, in process (design 11-plugin-import); --source, --from, commands and the other sources stay here.

const USAGE = `usage: npm run factory -- plugins list [--kind ${PLUGIN_KINDS.join("|")}]
usage: npm run factory -- plugins import [--dry-run] [--kind ${IMPORT_KINDS.join("|")}|all] [--source ${IMPORT_SOURCES.join("|")}] [--from <path>]`;

/** The kinds to list, or null when the arguments are not a plugins list command. */
function parseListArgs(args: readonly string[]): readonly PluginKind[] | null {
  const [sub, ...rest] = args;
  if (sub !== "list") return null;
  if (rest.length === 0) return PLUGIN_KINDS;
  if (rest.length === 2 && rest[0] === "--kind" && (PLUGIN_KINDS as readonly string[]).includes(rest[1]!)) return [rest[1] as PluginKind];
  return null;
}

const HEADINGS: Record<PluginKind, string> = { mcp: "MCP servers", skill: "Skills", tool: "Tools" };

interface ImportArgs {
  dryRun: boolean;
  kinds: readonly ImportKind[];
  sources: readonly ImportSource[];
  /** `--from <path>`: scan only this folder. */
  from: string | null;
}

/** The parsed arguments; null when they are not `import` with known flags and values. */
function parseImportArgs(args: readonly string[]): ImportArgs | null {
  const [sub, ...rest] = args;
  if (sub !== "import") return null;
  const out: ImportArgs = { dryRun: false, kinds: IMPORT_KINDS, sources: IMPORT_SOURCES, from: null };
  for (let n = 0; n < rest.length; n++) {
    const [flag, inline] = rest[n]!.split(/=(.*)/s, 2) as [string, string?];
    if (flag === "--dry-run" && inline === undefined) {
      out.dryRun = true;
      continue;
    }
    const value = inline ?? rest[++n];
    if (flag === "--kind" && value === "all") out.kinds = IMPORT_KINDS;
    else if (flag === "--kind" && (IMPORT_KINDS as readonly string[]).includes(value ?? "")) out.kinds = [value as ImportKind];
    else if (flag === "--source" && (IMPORT_SOURCES as readonly string[]).includes(value ?? "")) out.sources = [value as ImportSource];
    else if (flag === "--from" && value !== undefined && value !== "") out.from = value;
    else return null;
  }
  return out;
}

export default defineCommand({
  names: ["plugins"],
  usage: `  plugins list [--kind mcp|skill|tool]
               lists what the agents can use, the rows of the dashboard's Plugins page: MCP servers (name, status
               approved|waiting|off, source, description), skills (name, folder, description, roles, last used)
               and tools (name, origin, read-only, roles, last used, description). Never an env value or a
               descriptor body. Approve or revoke an MCP server with npm run factory -- pack approve|revoke mcp_server <name>
  plugins import [--dry-run] [--kind skill|command|mcp_server|all] [--source <source>] [--from <path>]
               finds the skills, commands and MCP servers Claude Code and Codex use: ~/.claude.json,
               ~/.claude/skills/, ~/.claude/commands/*.md, enabled Claude Code plugins, ~/.codex/config.toml,
               ~/.codex/skills/, the managed repo's .mcp.json and .claude/skills/, and Claude Desktop's config.
               --source picks one of ${IMPORT_SOURCES.join(", ")}. --from <path> scans only that folder
               (skills/<name>/SKILL.md, commands/*.md, .mcp.json). Stores every item as a pointer, never a copy:
               a skill or command as its path and SHA-256, an MCP server as its file, key and SHA-256, pending.
               A changed item updates its row; an MCP server is then pending again. Starts, approves and grants
               nothing. --dry-run lists what it finds and writes nothing. Exits 1 when a config does not parse`,
  async run(args, ctx) {
    const kinds = parseListArgs(args);
    if (kinds !== null) return list(ctx, kinds);
    const cmd = parseImportArgs(args);
    if (cmd === null) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    const { found, errors } = await scan(ctx, cmd);
    for (const e of errors) console.error(e.message);
    const code = errors.length > 0 ? 1 : 0;
    if (cmd.dryRun) {
      for (const item of found) console.log(foundLine(item));
      console.log(`dry run: ${found.length} found, nothing stored`);
      return code;
    }
    if (found.length === 0) {
      console.log("nothing found to import");
      return code;
    }
    return Math.max(code, await store(ctx, cmd, found));
  },
});

/** The folder `--from` names, or every user-level source and the configured repo. Reads only. */
async function scan(ctx: CommandContext, cmd: ImportArgs): Promise<ScanResult> {
  if (cmd.from !== null) return scanFolder(cmd.from, cmd.kinds);
  const { repo } = (await ctx.load()).config;
  return scanUserConfigs({ home: homedir(), sources: cmd.sources, kinds: cmd.kinds, repos: [{ name: repo.name, path: repo.path }] });
}

/** Prints the Plugins page's rows of the given kinds. */
async function list(ctx: CommandContext, kinds: readonly PluginKind[]): Promise<number> {
  const loaded = await ctx.load();
  // The configured clock, egress scanner (the Withholder), store and shared storage (last used), as `factory ui` builds them.
  const p = new Plugins(loaded);
  const clock = await p.clock();
  const secrets = await p.secrets();
  const scanner = await p.scanner(secrets);
  await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
  const store = await p.store(secrets, clock);
  try {
    await store.migrate();
    const storage = await createPlugin(loaded.registry, "storage", loaded.plugins.storage, p.base);
    const rows = await pluginRows({ store, scanner, storage }, settingsBase(loaded), await capabilitySources(loaded, store));
    for (const kind of kinds) {
      if (kinds.length > 1) console.log(`${HEADINGS[kind]}:`);
      const lines = pluginLines(rows, kind);
      for (const line of lines) console.log(line);
      if (lines.length === 0) console.log(`no ${HEADINGS[kind].toLowerCase()}`);
    }
    return 0;
  } finally {
    await store.close();
  }
}

/**
 * The found items plugins.import stores as this command would: with every source scanned and no --from, those of the
 * page's sources and kinds, except an MCP server whose key another source holds too (its `@<source>` name is decided
 * over the whole scan). The capability scans the page's sources again and names the items by kind, source and name.
 */
function pageItems(cmd: ImportArgs, found: readonly Found[]): Set<Found> {
  if (cmd.from !== null || cmd.sources.length !== IMPORT_SOURCES.length) return new Set();
  const isPage = (f: Found) => (PAGE_SOURCES as readonly string[]).includes(f.source) && PAGE_KINDS.includes(f.kind);
  const elsewhere = new Set(found.filter((f) => f.kind === "mcp_server" && !isPage(f)).map((f) => f.name));
  return new Set(found.filter((f) => isPage(f) && !(f.kind === "mcp_server" && elsewhere.has(f.name))));
}

/** One result of plugins.import, as its output schema declares it. */
interface PageResult {
  kind: Found["kind"];
  source: string;
  name: string;
  outcome: ImportOutcome["outcome"] | "not_found";
  rules: string[];
  line: string;
}

/**
 * Posts `items` to plugins.import in process (the registry's own write: its input check, run and output check), as the
 * CLI identity, in batches of the capability's MAX_ITEMS, then runs one gate pass. Throws on a refusal. Each result
 * keeps this scan's item, so its line is the CLI's (with the skill's sha256).
 */
async function importViaCapability(loaded: Loaded, added_by: string, items: readonly Found[]): Promise<(ImportOutcome | { outcome: "not_found"; line: string; item: Found })[]> {
  return gatedImport(loaded, async ({ store, clock, scanner }) => {
    // plugins.import's run reads only these: the store, clock, scanner and the acting factory user.
    const d = { store, clock, scanner, pauses: { principal: async () => added_by } } as unknown as ServerDeps;
    const byKey = new Map(items.map((f) => [keyOf(f), f]));
    const out = [];
    for (let n = 0; n < items.length; n += MAX_ITEMS) {
      const batch = items.slice(n, n + MAX_ITEMS).map(({ kind, source, name }) => ({ kind, source, name }));
      const r = await registryWrite(REGISTRY, d, PLUGINS_IMPORT_PATH, { items: batch }, new Withholder(scanner));
      const value = r.value as { results?: PageResult[]; error?: string };
      if (r.status !== 200 || value.results === undefined) throw new Error(value.error ?? `plugins.import answered ${r.status}`);
      for (const x of value.results) {
        const item = byKey.get(keyOf(x))!;
        out.push(x.outcome === "not_found" ? { outcome: x.outcome, line: x.line, item } : x.outcome === "refused" ? { outcome: x.outcome, rules: x.rules, item } : { outcome: x.outcome, item });
      }
    }
    const refs = new SkillRefsStore(storeSql(store), () => clock.now().toISOString());
    return { result: out, refPath: (id) => refs.pathOf(id) };
  });
}

/**
 * Stores what the scan found, as the CLI identity, in the configured store: the page's items through plugins.import,
 * the rest through the importer here. Prints each item's line in the scan's order.
 */
async function store(ctx: CommandContext, cmd: ImportArgs, found: readonly Found[]): Promise<number> {
  const loaded = await ctx.load();
  const page = pageItems(cmd, found);
  const rest = found.filter((f) => !page.has(f));
  const byItem = new Map<Found, ImportOutcome | { outcome: "not_found"; line: string; item: Found }>();
  try {
    const env = await cliEnvironment(loaded.root);
    if (rest.length > 0) for (const r of await storeFound(loaded, env, rest)) byItem.set(r.item, r);
    if (page.size > 0) for (const r of await importViaCapability(loaded, cliIdentity(cliUserConfig(loaded.file), env).user, [...page])) byItem.set(r.item, r);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  let code = 0;
  for (const item of found) {
    const r = byItem.get(item)!;
    if (r.outcome === "not_found") console.error(r.line);
    else (r.outcome === "refused" ? console.error : console.log)(importLine(r));
    if (r.outcome === "refused" || r.outcome === "not_found") code = 1;
  }
  return code;
}
