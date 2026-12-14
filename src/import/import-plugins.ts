// `factory plugins import` storage (design 11-plugin-import), shared by the CLI and the Plugins page's Import. Every
// item is stored as a pointer, never a copy:
// - a skill or command: one `ext_skill_refs` row per (source, path) with its kind, name and SHA-256; a changed file
//   updates that row (`updated skill <name>`), never adds a second one. A skill's whole folder goes through scanSkillFolder
//   first (a finding is refused: no ref, no version); then, when its folder hash (capabilities skillVersion) is
//   not its latest version's, the next `ext_skill_versions` row keeps the text, with its gate row in pending (design
//   07-self-improvement). A command gets no version;
// - an MCP server, after the same three scans `factory pack add` runs (pack-scans.ts): one pending
//   `ext_packs_entries` pointer row (source, file, key and the SHA-256 of its allow-listed descriptor) through
//   PackEntriesStore.storePointer. A changed entry is pending again. No command, args, env or URL is stored.
// Nothing here starts, approves or grants an MCP server, and nothing writes to a scanned file. After the items are
// stored, `factory plugins import` runs one new-version gate pass (gatedImport, src/skill-evals.ts): each
// pending gate, and each running one whose lease ended, has its skill's suite run on its version. The CLI's items of
// the page's sources and kinds go through the declared capability plugins.import in process (storeFound's
// viaCapability), the same write the Plugins page posts. The selection (`--source`, `--kind`, `--from`, `--dry-run`)
// is here too, shared by the CLI (parseImportArgs) and the chat's plugins_import (selectionOf, chatPluginImport).

import { sha256Hex } from "../shared/hash.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { insertOrSkip } from "../bus/index.js";
import type { Loaded } from "../load-config.js";
import { cliUserConfig } from "../shared/cli-user-config.js";
import { type CliEnvironment, cliIdentity } from "../shared/cli-identity.js";
import { SqlSkillEvalStore } from "../impl/store/sql/skill-evals.js";
import { storeSql } from "../impl/store/sql/store-sql.js";
import { scanSkillFolder } from "./skill-folder.js";
import { skillVersion } from "../runtime/capabilities/capabilities.js";
import { gatedImport } from "../skill-evals.js";
import type { Timestamp } from "../shared/types.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import { PackEntriesStore, canonicalJson, descriptionHash } from "../packs/pack-entries.store.js";
import { scanDescriptor } from "../packs/pack-scans.js";
import type { SqlDriver } from "../state/index.js";
import type { ServerDeps } from "../ui/server.js";
import type { PluginImport, PluginSelectionInput } from "../core/chat-agent-tools.js";
import { type Found, type FoundFile, type FoundMcpServer, IMPORT_KINDS, IMPORT_SOURCES, type ImportKind, type ImportSource, type ManagedRepo, type ScanResult, scanFolder, scanUserConfigs } from "./scan.js";

export type ImportOutcome =
  | { readonly outcome: "stored" | "updated" | "already_added"; readonly item: Found }
  | { readonly outcome: "refused"; readonly item: Found; readonly rules: readonly string[] };

/** A ref's ID: it follows from the unique key, so a rerun or a second worker makes the same row. */
export const skillRefId = (s: Pick<FoundFile, "source" | "path">): string => `sr_${sha256Hex(`${s.source}\n${s.path}`, 32)}`;

export class SkillRefsStore {
  constructor(
    private readonly db: SqlDriver,
    /** The import's time, ISO (the injected Clock). */
    private readonly now: () => string,
  ) {}

  /** Stores the pointer, or updates the one stored for its source and path when its SHA-256, folder version or kind changed. */
  async insert(s: FoundFile, added_by: string, folder_sha256: string | null = null): Promise<"stored" | "updated" | "already_added"> {
    const at = this.now();
    const id = skillRefId(s);
    if (await insertOrSkip(
      this.db,
      "ext_skill_refs (id, source, kind, name, path, sha256, folder_sha256, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, s.source, s.kind, s.name, s.path, s.sha256, folder_sha256, added_by, at, at],
    )) return "stored";
    const changed = await this.db.run(
      "UPDATE ext_skill_refs SET kind = ?, name = ?, sha256 = ?, folder_sha256 = ?, updated_at = ? WHERE source = ? AND path = ? AND (sha256 <> ? OR kind <> ? OR COALESCE(folder_sha256, '') <> COALESCE(?, ''))",
      [s.kind, s.name, s.sha256, folder_sha256, at, s.source, s.path, s.sha256, s.kind, folder_sha256],
    );
    return changed === 1 ? "updated" : "already_added";
  }

  /** The stored path (a skill's SKILL.md) of ref `id`; null for an unknown ref. */
  async pathOf(id: string): Promise<string | null> {
    const [row] = await this.db.all("SELECT path FROM ext_skill_refs WHERE id = ?", [id]);
    return row ? String(row.path) : null;
  }

  /** The stored row of (source, path): its kind, name, SHA-256 and folder version; null when none. */
  async find(source: string, path: string): Promise<{ kind: string; name: string; sha256: string; folder_sha256: string | null } | null> {
    const [row] = await this.db.all("SELECT kind, name, sha256, folder_sha256 FROM ext_skill_refs WHERE source = ? AND path = ?", [source, path]);
    return row ? { kind: String(row.kind), name: String(row.name), sha256: String(row.sha256), folder_sha256: row.folder_sha256 === null ? null : String(row.folder_sha256) } : null;
  }

  /** Deletes the skill ref row of (source, path), and only it: the file and the stored versions stay. True when a row went. */
  async removeSkill(source: string, path: string): Promise<boolean> {
    return (await this.db.run("DELETE FROM ext_skill_refs WHERE source = ? AND path = ? AND kind = 'skill'", [source, path])) === 1;
  }

  /** True when this exact file (its source, path, kind and SHA-256) is stored. */
  async has(s: FoundFile): Promise<boolean> {
    const rows = await this.db.all("SELECT 1 AS hit FROM ext_skill_refs WHERE source = ? AND path = ? AND kind = ? AND sha256 = ?", [s.source, s.path, s.kind, s.sha256]);
    return rows.length > 0;
  }
}

/** The keys more than one source holds among `found`: such a server is named `<key>@<source>`. */
export function sharedKeys(found: readonly Found[]): Set<string> {
  const sources = new Map<string, Set<string>>();
  for (const f of found) if (f.kind === "mcp_server") sources.set(f.name, (sources.get(f.name) ?? new Set()).add(f.source));
  return new Set([...sources].filter(([, s]) => s.size > 1).map(([k]) => k));
}

/** What an import writes with: the store, its time, the egress scanner and the importer's user ID. */
export interface ImportDeps {
  readonly db: SqlDriver;
  readonly now: () => string;
  readonly scanner: EgressScanner;
  readonly added_by: string;
}

/** True when this exact item is stored: a file's pointer with its SHA-256, an MCP server's pointer with its hash. */
export async function isStored(db: SqlDriver, item: Found): Promise<boolean> {
  if (item.kind !== "mcp_server") return new SkillRefsStore(db, () => "").has(item);
  const rows = await db.all(
    "SELECT 1 AS hit FROM ext_packs_entries WHERE kind = 'mcp_server' AND source = ? AND source_file = ? AND source_key = ? AND description_hash = ?",
    [item.source, item.file, item.name, descriptionHash(item.descriptor)],
  );
  return rows.length > 0;
}

async function importServer(d: ImportDeps, item: FoundMcpServer, shared: boolean): Promise<ImportOutcome> {
  const rules = await scanDescriptor(d.scanner, item.descriptor, canonicalJson(item.descriptor));
  if (rules.length > 0) return { outcome: "refused", item, rules };
  const r = await new PackEntriesStore(d.db, d.now).storePointer(
    { source: item.source, file: item.file, key: item.name, description_hash: descriptionHash(item.descriptor), added_by: d.added_by },
    shared,
  );
  return { outcome: r.outcome, item };
}

/**
 * A skill: its whole folder is scanned (scanSkillFolder; any finding, a file that cannot be read included, is refused
 * and nothing is stored), its ref stored or updated with the folder's version, and the next version recorded when that
 * changed. A command is only its ref. Skill files are read, never written.
 */
export async function importFile(d: ImportDeps, item: FoundFile): Promise<ImportOutcome> {
  const text = item.kind === "skill" ? await readFile(item.path, "utf8").catch(() => null) : null;
  if (item.kind === "skill") {
    const rules = await scanSkillFolder(dirname(item.path), d.scanner);
    if (rules.length > 0) return { outcome: "refused", item, rules };
  }
  const folder_hash = text === null ? null : await skillVersion(dirname(item.path)).catch(() => null);
  const outcome = await new SkillRefsStore(d.db, d.now).insert(item, d.added_by, folder_hash);
  if (text !== null && folder_hash !== null) {
    await new SqlSkillEvalStore(d.db, () => d.now() as Timestamp).recordSkillVersion({ ref_id: skillRefId(item), folder_hash, text, source: item.source });
  }
  return { outcome, item };
}

/** What refresh and remove answer for one skill ref: `line` is plain words, with no hash. */
export interface SkillRefResult {
  readonly outcome: "current" | "updated" | "refused" | "removed" | "absent";
  readonly name: string;
  readonly source: string;
  readonly rules: readonly string[];
  readonly line: string;
}

const skillLine = (outcome: string, name: string, source: string, tail = ""): string => `${outcome} skill ${name} from ${source}${tail}`;
const nameOfPath = (path: string): string => basename(dirname(path));

/**
 * Refresh of the skill ref (source, path): the file's SHA-256 is the row's and so is the folder's version (a row with
 * none is compared by SKILL.md only), `current`, nothing written; else the import path runs (the folder scan first, a
 * finding refuses and changes nothing; then the row is updated and the next version recorded). A missing file is
 * refused with the row unchanged. Null: no skill row (a command is not one).
 */
export async function refreshSkillRef(d: ImportDeps, source: string, path: string): Promise<SkillRefResult | null> {
  const row = await new SkillRefsStore(d.db, d.now).find(source, path);
  if (row === null || row.kind !== "skill") return null;
  const bytes = await readFile(path).catch(() => null);
  if (bytes === null) return { outcome: "refused", name: row.name, source, rules: [], line: skillLine("refused", row.name, source, ": SKILL.md is missing") };
  const sha256 = sha256Hex(bytes);
  const folderKept = async () => row.folder_sha256 === null || (await skillVersion(dirname(path)).catch(() => null)) === row.folder_sha256;
  if (sha256 === row.sha256 && await folderKept()) return { outcome: "current", name: row.name, source, rules: [], line: skillLine("current", row.name, source) };
  const r = await importFile(d, { kind: "skill", source, name: row.name, path, sha256 });
  if (r.outcome === "refused") return { outcome: "refused", name: row.name, source, rules: r.rules, line: skillLine("refused", row.name, source, `: ${r.rules.join(", ")}`) };
  return { outcome: "updated", name: row.name, source, rules: [], line: skillLine("updated", row.name, source) };
}

/** Remove of the skill ref (source, path): `removed`, or `absent` when no row. Null: the row is not a skill. */
export async function removeSkillRef(d: ImportDeps, source: string, path: string): Promise<SkillRefResult | null> {
  const refs = new SkillRefsStore(d.db, d.now);
  const row = await refs.find(source, path);
  if (row !== null && row.kind !== "skill") return null;
  const removed = row !== null && await refs.removeSkill(source, path);
  const name = row?.name ?? nameOfPath(path);
  return { outcome: removed ? "removed" : "absent", name, source, rules: [], line: skillLine(removed ? "removed" : "absent", name, source) };
}

/** Stores one item; an MCP server or skill that fails a scan is refused and not stored. `shared`: sharedKeys of the scan. */
export async function importItem(d: ImportDeps, item: Found, shared: ReadonlySet<string>): Promise<ImportOutcome> {
  return item.kind === "mcp_server" ? importServer(d, item, shared.has(item.name)) : importFile(d, item);
}

/** The sources and kinds the Plugins page lists and imports, the ones plugins.import takes. */
export const PAGE_SOURCES: readonly ImportSource[] = ["claude", "codex"];
export const PAGE_KINDS: readonly ImportKind[] = ["skill", "mcp_server"];

/** The most items one plugins.import call may name. */
export const MAX_IMPORT_ITEMS = 500;

/** What the page and plugins.import name an item by: its kind, its source and its name (a skill's folder name). */
export const itemKey = (i: { kind: string; source: string; name: string }): string => `${i.kind}\n${i.source}\n${i.name}`;

/** One item's result: an import outcome, or a page item plugins.import no longer found, with its line. */
export type StoreResult = ImportOutcome | { readonly outcome: "not_found"; readonly item: Found; readonly line: string };

/**
 * The items of a scan of every source that plugins.import stores as the importer here would: those of the page's
 * sources and kinds, except an MCP server whose key a source off the page holds too (its
 * `@<source>` name is decided over the whole scan, and the capability scans only the page's sources).
 */
export function pageItems(found: readonly Found[]): Set<Found> {
  const isPage = (f: Found) => (PAGE_SOURCES as readonly string[]).includes(f.source) && PAGE_KINDS.includes(f.kind);
  const elsewhere = new Set(found.filter((f) => f.kind === "mcp_server" && !isPage(f)).map((f) => f.name));
  return new Set(found.filter((f) => isPage(f) && !(f.kind === "mcp_server" && elsewhere.has(f.name))));
}

/** plugins.import's result, as its output schema declares it. */
interface CapabilityResult {
  kind: ImportKind;
  source: string;
  name: string;
  outcome: ImportOutcome["outcome"] | "not_found";
  rules: string[];
  line: string;
}

/** One POST of plugins.import, `{ items }` as its input declares them: the registry's write in process. */
export type PostImport = (body: { items: ItemKey[] }) => Promise<{ status: number; value: unknown }>;

/**
 * Posts `items` to plugins.import through `post`, in batches of MAX_IMPORT_ITEMS: each item with its result, in order,
 * and the source errors of every batch. Throws on a refusal. Results are matched by position, since the output's
 * names may come back withheld.
 */
async function postInBatches<T extends ItemKey>(post: PostImport, items: readonly T[]): Promise<{ results: [T, CapabilityResult][]; errors: string[] }> {
  const results: [T, CapabilityResult][] = [];
  const errors: string[] = [];
  for (let n = 0; n < items.length; n += MAX_IMPORT_ITEMS) {
    const batch = items.slice(n, n + MAX_IMPORT_ITEMS);
    const r = await post({ items: batch.map(({ kind, source, name }) => ({ kind, source, name })) });
    const value = r.value as { results?: CapabilityResult[]; errors?: { message: string }[]; error?: string };
    if (r.status !== 200 || value.results?.length !== batch.length) throw new Error(value.error ?? `plugins.import answered ${r.status}`);
    for (const [k, x] of value.results.entries()) results.push([batch[k]!, x]);
    errors.push(...(value.errors ?? []).map((e) => e.message));
  }
  return { results, errors };
}

/**
 * Posts `items` to the declared capability plugins.import in process (the registry's own write: its input check, run
 * and output check), as `added_by`. Throws on a refusal. Each result keeps the caller's item, so its line is the
 * CLI's (a skill with its sha256). The registry is imported here, at the call, so loading this module never loads the
 * capabilities (whose run imports the page's handler, which imports this module).
 */
async function importThroughCapability(d: Pick<ServerDeps, "store" | "scanner"> & { clock: { now(): Date } }, added_by: string, items: readonly Found[]): Promise<StoreResult[]> {
  const { results } = await postInBatches((body) => postCapability("plugins.import", d, added_by, body), items);
  return results.map(([item, x]): StoreResult => (x.outcome === "not_found" ? { outcome: x.outcome, item, line: x.line } : x.outcome === "refused" ? { outcome: x.outcome, item, rules: x.rules } : { outcome: x.outcome, item }));
}

/** One POST of the declared capability `id` in process, as `added_by` (the registry's input check, run and output check). */
async function postCapability(id: string, d: Pick<ServerDeps, "store" | "scanner"> & { clock: { now(): Date } }, added_by: string, body: unknown): Promise<{ status: number; value: unknown }> {
  const [{ REGISTRY }, { registryWrite }, { Withholder }] = await Promise.all([import("../api/index.js"), import("../api/registry.js"), import("../ui/withhold.js")]);
  const cap = REGISTRY.capabilities.find((c) => c.id === id)!;
  // The capability's run reads only these: the store, clock, scanner and the acting factory user.
  const deps = { ...d, pauses: { principal: async () => added_by } } as unknown as ServerDeps;
  return registryWrite(REGISTRY, deps, cap.path, body, new Withholder(d.scanner));
}

/**
 * `factory plugins skills refresh|remove|apply <path>`: the declared capability plugins.skills.<action> in process, as the CLI
 * identity, for the skill ref the path names. Returns the line and the exit code. A path two sources hold is refused,
 * naming both; an unknown path to refresh is refused; to remove, it is `absent` (exit 0), to apply, `absent` (exit 1).
 * `choice` is apply's run kinds and file patterns.
 */
export async function skillRefCommand(loaded: Loaded, env: CliEnvironment, action: "refresh" | "remove" | "apply", rawPath: string, choice?: { run_kinds: readonly string[]; file_patterns: readonly string[] }): Promise<{ line: string; code: number }> {
  const added_by = cliIdentity(cliUserConfig(loaded.file), env).user;
  const path = resolve(rawPath);
  return gatedImport(loaded, async ({ store, clock, scanner }) => {
    const rows = await storeSql(store).all("SELECT source FROM ext_skill_refs WHERE path = ? AND kind = 'skill' ORDER BY source", [path]);
    const sources = rows.map((r) => String(r.source));
    let out: { line: string; code: number };
    if (sources.length > 1) out = { line: `refused: ${path} is held by ${sources.join(" and ")}`, code: 1 };
    else if (sources.length === 0 && action === "refresh") out = { line: `no imported skill at ${path}`, code: 1 };
    else if (sources.length === 0) out = { line: `absent skill ${nameOfPath(path)}`, code: action === "apply" ? 1 : 0 };
    else {
      const r = await postCapability(`plugins.skills.${action}`, { store, scanner, clock }, added_by, { source: sources[0], path, ...(action === "apply" ? choice : {}) });
      const v = r.value as { outcome?: string; line?: string; error?: string };
      out = r.status === 200 && v.line !== undefined ? { line: v.line, code: v.outcome === "refused" ? 1 : 0 } : { line: v.error ?? `plugins.skills.${action} answered ${r.status}`, code: 1 };
    }
    return { result: out, refPath: (id) => new SkillRefsStore(storeSql(store), () => "").pathOf(id) };
  });
}

/** What an item is named by in a selection: its kind, its source and its name. */
export interface ItemKey {
  readonly kind: ImportKind;
  readonly source: string;
  readonly name: string;
}

/**
 * The CLI's selection (`--source`, `--kind`, `--from`, `--dry-run`), shared by `factory plugins import` and the chat's
 * plugins_import (design 11-plugin-import): which sources and kinds to scan, or one folder, and, from the chat, the
 * items to keep of that scan.
 */
export interface ImportSelection {
  readonly dry_run: boolean;
  readonly kinds: readonly ImportKind[];
  readonly sources: readonly ImportSource[];
  /** `--from <path>`: scan only this folder. */
  readonly from: string | null;
  /** Only these items of the scan; null: every item found. */
  readonly items: readonly ItemKey[] | null;
}

const isKind = (v: unknown): v is ImportKind => (IMPORT_KINDS as readonly unknown[]).includes(v);
const isSource = (v: unknown): v is ImportSource => (IMPORT_SOURCES as readonly unknown[]).includes(v);

/** The CLI's arguments after `plugins` as a selection; null when they are not `import` with known flags and values. */
export function parseImportArgs(args: readonly string[]): ImportSelection | null {
  const [sub, ...rest] = args;
  if (sub !== "import") return null;
  let out: ImportSelection = { dry_run: false, kinds: IMPORT_KINDS, sources: IMPORT_SOURCES, from: null, items: null };
  for (let n = 0; n < rest.length; n++) {
    const [flag, inline] = rest[n]!.split(/=(.*)/s, 2) as [string, string?];
    if (flag === "--dry-run" && inline === undefined) {
      out = { ...out, dry_run: true };
      continue;
    }
    const value = inline ?? rest[++n];
    if (flag === "--kind" && value === "all") out = { ...out, kinds: IMPORT_KINDS };
    else if (flag === "--kind" && isKind(value)) out = { ...out, kinds: [value] };
    else if (flag === "--source" && isSource(value)) out = { ...out, sources: [value] };
    else if (flag === "--from" && value !== undefined && value !== "") out = { ...out, from: value };
    else return null;
  }
  return out;
}

/**
 * The chat's plugins_import input as a selection: the same choices as the CLI's flags, `sources` and `kinds` as lists
 * (absent: the page's, the ones plugins.import stores), or why it is not one.
 */
export function selectionOf(input: PluginSelectionInput & { dry_run?: boolean }): ImportSelection | string {
  const sources = input.sources ?? PAGE_SOURCES;
  const kinds = input.kinds ?? PAGE_KINDS;
  if (sources.length === 0 || !sources.every(isSource)) return `sources must name one or more of ${IMPORT_SOURCES.join(", ")}`;
  if (kinds.length === 0 || !kinds.every(isKind)) return `kinds must name one or more of ${IMPORT_KINDS.join(", ")}`;
  const items = input.items ?? null;
  if (items !== null && (items.length === 0 || items.length > MAX_IMPORT_ITEMS || !items.every((i) => isKind(i.kind)))) {
    return `items must be 1 to ${MAX_IMPORT_ITEMS} items, each of kind ${IMPORT_KINDS.join(", ")}`;
  }
  return { dry_run: input.dry_run ?? false, kinds, sources, from: input.from ?? null, items: items as readonly ItemKey[] | null };
}

/**
 * What a selection finds: the folder `from` names, or its sources under `home` and in `repos`, with only its items
 * when it names some (`missing`: the named items the scan did not find). Reads only.
 */
export async function scanSelection(sel: ImportSelection, where: { home: string; repos: readonly ManagedRepo[] }): Promise<ScanResult & { missing: ItemKey[] }> {
  const { found, errors } = sel.from !== null ? await scanFolder(sel.from, sel.kinds) : await scanUserConfigs({ home: where.home, sources: sel.sources, kinds: sel.kinds, repos: where.repos });
  if (sel.items === null) return { found, errors, missing: [] };
  const named = new Set(sel.items.map(itemKey));
  const seen = new Set(found.map(itemKey));
  return { found: found.filter((f) => named.has(itemKey(f))), errors, missing: sel.items.filter((i) => !seen.has(itemKey(i))) };
}

/**
 * The CLI's items that go through plugins.import: with every source scanned and no `--from`, the page's (pageItems);
 * none for a `--source` or `--from` run, whose items the importer here stores.
 */
export const viaCapabilityOf = (sel: ImportSelection, found: readonly Found[]): ReadonlySet<Found> =>
  sel.from === null && sel.sources.length === IMPORT_SOURCES.length ? pageItems(found) : new Set();

/** True for an item plugins.import takes: one of the page's sources and kinds. */
const isPageItem = (i: ItemKey): boolean => (PAGE_SOURCES as readonly string[]).includes(i.source) && PAGE_KINDS.includes(i.kind);

/**
 * The chat's plugins_import (design 04-chat-agent): finds the selection's items under `home` (no managed repo: the
 * server's deps name none, as the page scans), and stores them through plugins.import with `post`. An item of
 * another source or kind is not posted: it answers not_found, naming `factory plugins import`, which stores it.
 */
export function chatPluginImport(post: PostImport, home: string = homedir()): PluginImport {
  return {
    async find(input) {
      const sel = selectionOf(input);
      if (typeof sel === "string") return { refuse: sel };
      const { found, errors, missing } = await scanSelection(sel, { home, repos: [] });
      return { found: found.map((f) => ({ kind: f.kind, source: f.source, name: f.name, line: foundLine(f) })), missing, errors: errors.map((e) => e.message) };
    },
    async store(items) {
      const keys = items.filter((i): i is ItemKey => isKind(i.kind));
      const posted = await postInBatches(post, keys.filter(isPageItem));
      const byItem = new Map(posted.results.map(([i, x]) => [i, x]));
      const results = keys.map((i) => {
        const x = byItem.get(i);
        if (x) return { kind: i.kind, source: i.source, name: i.name, outcome: x.outcome, line: x.line };
        return { kind: i.kind, source: i.source, name: i.name, outcome: "not_found" as const, line: `not imported ${i.kind} ${i.name} from ${i.source}: the chat imports ${PAGE_KINDS.join(" and ")} items from ${PAGE_SOURCES.join(" and ")} only; run \`factory plugins import\` for it` };
      });
      return { results, errors: posted.errors };
    },
  };
}

/**
 * Opens the configured store (migrated) and stores `found` as the CLI identity's user ID, with the configured
 * clock and egress scanner, through the same registry as build(), then runs one gate pass over the store's due
 * version gates. The items in `viaCapability` go through plugins.import, the rest through importItem here. Results
 * are in `found`'s order. Throws on a bad `cli_user` config or a refusal of plugins.import.
 */
export async function storeFound(loaded: Loaded, env: CliEnvironment, found: readonly Found[], viaCapability: ReadonlySet<Found> = new Set()): Promise<StoreResult[]> {
  const added_by = cliIdentity(cliUserConfig(loaded.file), env).user;
  return gatedImport(loaded, async ({ store, clock, scanner }) => {
    const d: ImportDeps = { db: storeSql(store), now: () => clock.now().toISOString(), scanner, added_by };
    const shared = sharedKeys(found);
    const byItem = new Map<Found, StoreResult>();
    for (const item of found) if (!viaCapability.has(item)) byItem.set(item, await importItem(d, item, shared));
    const page = found.filter((f) => viaCapability.has(f));
    if (page.length > 0) for (const r of await importThroughCapability({ store, clock, scanner }, added_by, page)) byItem.set(r.item, r);
    const refs = new SkillRefsStore(d.db, d.now);
    return { result: found.map((f) => byItem.get(f)!), refPath: (id) => refs.pathOf(id) };
  });
}

const what = (i: Found): string => `${i.kind} ${i.name} from ${i.source}`;

/** The dry run's line for one found item. */
export const foundLine = (i: Found): string => `found ${what(i)}`;

/** The import's line for one item: stored, updated, already added, or refused with the failed rules' names. */
export function importLine(r: ImportOutcome): string {
  if (r.outcome === "refused") return `refused ${what(r.item)}: ${r.rules.join(", ")}`;
  if (r.outcome === "already_added") return `already added ${what(r.item)}`;
  if (r.item.kind === "mcp_server") return r.outcome === "updated" ? `updated ${what(r.item)}: changed, pending again` : `stored ${what(r.item)} as pending`;
  return `${r.outcome} ${what(r.item)} (sha256 ${r.item.sha256.slice(0, 12)})`;
}
