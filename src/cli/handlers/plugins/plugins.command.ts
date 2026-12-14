import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { GRANT_RUN_KINDS } from "../../../shared/config-types.js";
import { type ImportSelection, foundLine, importLine, parseImportArgs, scanSelection, skillRefCommand, storeFound, viaCapabilityOf } from "../../../import/import-plugins.js";
import { type Found, IMPORT_KINDS, IMPORT_SOURCES, type ScanResult } from "../../../import/scan.js";
import { capabilitySources } from "../../../ui/capabilities-api.js";
import { PLUGIN_KINDS, type PluginKind, pluginLines, pluginRows } from "../../../ui/plugins-api.js";
import { type CommandContext, defineCommand } from "../../command.js";
import { cliEnvironment } from "../../support.js";

// `factory plugins list [--kind mcp|skill|tool]` (design 09-dashboard-app, 2026-11-15): the Plugins page's rows,
// built by the same builder as GET /api/v1/plugins (pluginRows). "Plugins" are what the agents can use, not the
// factory's implementation plugins. Approve and revoke stay `factory pack approve|revoke` (decision 3).
// `factory plugins import` stores what Claude Code and Codex use (skills, commands and MCP servers) as pointers. The
// items of the page's sources and kinds (claude and codex; skill and mcp_server) go through the declared capability
// plugins.import, in process (design 11-plugin-import); --source, --from, commands and the other sources stay here.
// The selection (its flags, the scan and which items go through plugins.import) is src/import/import-plugins.ts's,
// shared with the chat's plugins_import.

const USAGE = `usage: npm run factory -- plugins list [--kind ${PLUGIN_KINDS.join("|")}]
usage: npm run factory -- plugins import [--dry-run] [--kind ${IMPORT_KINDS.join("|")}|all] [--source ${IMPORT_SOURCES.join("|")}] [--from <path>]
usage: npm run factory -- plugins skills refresh|remove <path>
usage: npm run factory -- plugins skills apply <path> --run <kind,...> [--files <glob,...>]`;

/** The kinds to list, or null when the arguments are not a plugins list command. */
function parseListArgs(args: readonly string[]): readonly PluginKind[] | null {
  const [sub, ...rest] = args;
  if (sub !== "list") return null;
  if (rest.length === 0) return PLUGIN_KINDS;
  if (rest.length === 2 && rest[0] === "--kind" && (PLUGIN_KINDS as readonly string[]).includes(rest[1]!)) return [rest[1] as PluginKind];
  return null;
}

/** `skills apply <path> --run <kind,...> [--files <glob,...>]`: the path and the two lists, or null for any other shape. */
function parseApplyArgs(args: readonly string[]): { path: string; run_kinds: string[]; file_patterns: string[] } | null {
  if (args[0] !== "skills" || args[1] !== "apply" || args[2] === undefined || args[2].startsWith("--")) return null;
  const rest = args.slice(3);
  const list = (v: string): string[] => (v === "" ? [] : v.split(","));
  if (rest[0] !== "--run" || rest[1] === undefined) return null;
  if (rest.length === 2) return { path: args[2], run_kinds: list(rest[1]), file_patterns: [] };
  if (rest.length === 4 && rest[2] === "--files" && rest[3] !== undefined) return { path: args[2], run_kinds: list(rest[1]), file_patterns: list(rest[3]) };
  return null;
}

const HEADINGS: Record<PluginKind, string> = { mcp: "MCP servers", skill: "Skills", tool: "Tools" };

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
               nothing. --dry-run lists what it finds and writes nothing. Exits 1 when a config does not parse
  plugins skills refresh|remove <path>
               refresh re-reads an imported skill's SKILL.md: unchanged says current and writes nothing; changed is
               egress-scanned, then its row is updated and the new text kept as a version; a missing file is refused.
               remove deletes the skill's row only: the file and its stored versions stay. One plain line, no hash
  plugins skills apply <path> --run <kind,...> [--files <glob,...>]
               chooses where an imported skill applies: the run kinds (${GRANT_RUN_KINDS.join(", ")}; --run "" applies to
               no run) and the file patterns it matches (none: every file). Stored on the skill's row; no run reads
               them yet. One plain line; exits 1 when the path is no imported skill`,
  async run(args, ctx) {
    if (args[0] === "skills" && (args[1] === "refresh" || args[1] === "remove") && args.length === 3) {
      const loaded = await ctx.load();
      const { line, code } = await skillRefCommand(loaded, await cliEnvironment(loaded.root), args[1], args[2]!);
      (code === 0 ? console.log : console.error)(line);
      return code;
    }
    const apply = parseApplyArgs(args);
    if (apply !== null) {
      const loaded = await ctx.load();
      const { line, code } = await skillRefCommand(loaded, await cliEnvironment(loaded.root), "apply", apply.path, apply);
      (code === 0 ? console.log : console.error)(line);
      return code;
    }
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
    if (cmd.dry_run) {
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

/** The folder `--from` names, or the selected user-level sources and the configured repo. Reads only. */
async function scan(ctx: CommandContext, cmd: ImportSelection): Promise<ScanResult> {
  const repos = cmd.from !== null ? [] : [(({ name, path }) => ({ name, path }))((await ctx.load()).config.repo)];
  return scanSelection(cmd, { home: homedir(), repos });
}

/** Prints the Plugins page's rows of the given kinds. */
async function list(ctx: CommandContext, kinds: readonly PluginKind[]): Promise<number> {
  const loaded = await ctx.load();
  // The configured clock, egress scanner (the Withholder), store and shared storage (last used), as `factory ui` builds them.
  const p = new ctx.wiring.Plugins(loaded);
  const clock = await p.clock();
  const secrets = await p.secrets();
  const scanner = await p.scanner(secrets);
  await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
  const store = await p.store(secrets, clock);
  try {
    await store.migrate();
    const storage = await ctx.wiring.createPlugin(loaded.registry, "storage", loaded.plugins.storage, p.base);
    const rows = await pluginRows({ store, scanner, storage }, ctx.wiring.settingsBase(loaded), await capabilitySources(loaded, store));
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
 * Stores what the scan found, as the CLI identity, in the configured store: the selection's items of plugins.import
 * through it (viaCapabilityOf), the rest through the importer. Prints each item's line in the scan's order.
 */
async function store(ctx: CommandContext, cmd: ImportSelection, found: readonly Found[]): Promise<number> {
  const loaded = await ctx.load();
  const viaCapability = viaCapabilityOf(cmd, found);
  let results;
  try {
    results = await storeFound(loaded, await cliEnvironment(loaded.root), found, viaCapability);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  for (const r of results) (r.outcome === "refused" || r.outcome === "not_found" ? console.error : console.log)(r.outcome === "not_found" ? r.line : importLine(r));
  return results.some((r) => r.outcome === "refused" || r.outcome === "not_found") ? 1 : 0;
}
