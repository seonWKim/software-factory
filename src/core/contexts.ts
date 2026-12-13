// Contexts (design 08-contexts): folders outside the repo the owner points the chat at, listed in the top-level
// `contexts` key of factory.config.json as { name, path, enabled (default true) }. Each entry is checked once at load
// with the `extra_deny_paths` rules (extra-deny-paths.ts, reused): absolute or `~/`, no glob, not `/` or the home
// folder, and overlapping (either way, symlinks resolved) none of the repo, the state folder or a sandbox deny path;
// it must also exist. Unlike `extra_deny_paths`, a refused entry is only reported: the loader logs it and leaves the
// context off, and startup goes on. The owner switches a context at runtime with `contexts_enabled` (name → on/off);
// a name it does not list keeps its config `enabled`. The chat gets two read-only tools over the enabled contexts,
// context_search and context_read; nothing here writes. Core does no I/O: every file read goes through a ContextReader.

import type { ChatTool } from "./chat-agent-tools.js"; import type { EgressScanner } from "../shared/egress-scanner.js";
import { type ExtraDenyContext, extraDenyPaths } from "./extra-deny-paths.js";
import { guardedReader } from "./secret-guard.js";
import { isRecord } from "../shared/is-record.js";
import { isUnder, normalize, relativeTo } from "../shared/tools/paths.js"; import { type ContextEntry } from "../shared/config-types.js";

export const CONTEXTS_KEY = "contexts";
/** The most hits context_search answers. */
export const CONTEXT_SEARCH_MAX_HITS = 20;
/** The most characters of a file context_read answers. */
export const CONTEXT_READ_MAX_CHARS = 16_000;
/** The most files one context_search reads, so a huge folder cannot stall a chat turn. */
export const CONTEXT_SEARCH_MAX_FILES = 2_000;
/** The most characters of a matching line a hit shows. */
const LINE_MAX = 200;
/** The most files one contexts.files answers. */
export const CONTEXT_FILES_MAX_ROWS = 20;
/** The most files and folders contextFiles lists per context: names only, so it can look further than a search that reads each file. */
const CONTEXT_FILES_MAX_LISTED = 10_000;
/** How long contextFiles keeps a folder's file names, so typing a name lists the folder once, not once per letter. */
const CONTEXT_FILES_KEEP_MS = 30_000;
/** Folders context_search never enters, beside every hidden one. */
const SKIPPED = new Set(["node_modules"]);

/** The file reads the tools make (compose.ts binds node fs; tests pass a fake). Nothing here writes. */
export interface ContextReader {
  /** A folder's entries; a symlink or anything that is neither file nor folder is `other`. */
  list(dir: string): Promise<{ name: string; type: "file" | "dir" | "other" }[]>;
  /** A file's text. */
  read(file: string): Promise<string>;
  /** The real path of `p` (symlinks resolved), or null when it does not exist. */
  realpath(p: string): Promise<string | null>;
}

/** What the load checks need: the extra_deny_paths context's home, expand and real, and the folders an entry may not overlap. */
export interface ContextsCheck extends Omit<ExtraDenyContext, "kept"> {
  repo: string;
  state: string;
  deny_paths: readonly string[];
}

/**
 * The checked `contexts` entries, and one problem per refused entry naming it and why. Absent: none. A refused entry
 * is left out; nothing throws.
 */
export function contextsConfig(raw: unknown, ctx: ContextsCheck): { contexts: ContextEntry[]; problems: string[] } {
  if (raw === undefined) return { contexts: [], problems: [] };
  if (!Array.isArray(raw)) return { contexts: [], problems: [`${CONTEXTS_KEY} must be a list of { name, path, enabled }; no context is on`] };
  const kept = [
    { name: "repo path", path: ctx.repo }, { name: "state folder (state_dir)", path: ctx.state },
    ...ctx.deny_paths.map((path) => ({ name: "sandbox deny path", path })),
  ];
  const contexts: ContextEntry[] = [], problems: string[] = [];
  const names = new Set<string>();
  (raw as unknown[]).forEach((entry, i) => {
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name.trim() : "";
    const at = `${CONTEXTS_KEY}[${i}]${name === "" ? "" : ` "${name}"`}`;
    if (!isRecord(entry) || name === "") return problems.push(`${at} needs a name; it stays off`);
    if (names.has(name)) return problems.push(`${at}: the name is given twice; it stays off`);
    names.add(name);
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") return problems.push(`${at}: enabled must be true or false; it stays off`);
    const path = entry.path;
    if (typeof path !== "string" || path === "") return problems.push(`${at} needs a path (absolute or ~/); it stays off`);
    const expanded = ctx.expand(path);
    if (expanded.startsWith("/") && ctx.real(normalize(expanded)) === null) return problems.push(`${at} (${path}) does not exist; it stays off`);
    const checked = extraDenyPaths([path], { ...ctx, kept });
    // extraDenyPaths names the entry as an extra_deny_paths one and says what a deny would do: named as a context here.
    const prefix = `extra_deny_paths[0] ${JSON.stringify(path)}`;
    if (checked.problems.length > 0) {
      for (const p of checked.problems) problems.push(`${at} (${path})${p.slice(prefix.length).replace(/, which would deny every file( in it)?/, "")}; it stays off`);
      return undefined;
    }
    contexts.push({ name, path: checked.paths.at(-1)!, enabled: entry.enabled !== false });
    return undefined;
  });
  return { contexts, problems };
}

/** `contexts_enabled` as stored: context name → true or false; anything else throws the settings message. */
export function parseContextsEnabled(value: unknown): Record<string, boolean> {
  if (!isRecord(value) || Object.entries(value).some(([k, v]) => k.trim() === "" || typeof v !== "boolean")) {
    throw new Error("contexts_enabled must be an object from context name to true or false");
  }
  return { ...(value as Record<string, boolean>) };
}

/** The contexts that are on: `switches` (contexts_enabled) first, else each one's config `enabled`. */
export const enabledContexts = (all: readonly ContextEntry[], switches: Readonly<Record<string, boolean>>): ContextEntry[] =>
  all.filter((c) => switches[c.name] ?? c.enabled);

const fail = (error_code: string, message: string) => ({ ok: false as const, error_code, message });
const arg = (args: unknown, field: string): string | null => {
  const v = isRecord(args) ? args[field] : undefined;
  return typeof v === "string" && v.trim() !== "" ? v : null;
};

/** One context_search hit: the context, the file's path in it, and the matching line (absent for a name match). */
export interface ContextHit { context: string; path: string; line?: number; text?: string }

/** The files of `root`, depth first, skipping hidden folders and node_modules (so .git too); at most CONTEXT_SEARCH_MAX_FILES. */
async function filesOf(reader: ContextReader, root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await reader.list(dir).catch(() => []);
    for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= CONTEXT_SEARCH_MAX_FILES) return;
      if (e.type === "dir" && !e.name.startsWith(".") && !SKIPPED.has(e.name)) await walk(`${dir}/${e.name}`);
      else if (e.type === "file") out.push(`${dir}/${e.name}`);
    }
  };
  await walk(root);
  return out;
}

/**
 * The files of `root` by name, the ones nearest the top first, skipping what filesOf skips. filesOf goes depth first and
 * stops at 2,000 files, so in a large folder its first deep sub-folder hides every other one; a name someone types is
 * most often near the top. No file is read.
 */
async function namesOf(reader: ContextReader, root: string): Promise<string[]> {
  const out: string[] = [];
  let level = [root], listed = 0;
  while (level.length > 0 && listed < CONTEXT_FILES_MAX_LISTED) {
    const next: string[] = [];
    // A few folders at a time, so a wide level opens no thousand folders at once.
    for (let i = 0; i < level.length && listed < CONTEXT_FILES_MAX_LISTED; i += 32) {
      const dirs = level.slice(i, i + 32);
      const lists = await Promise.all(dirs.map((d) => reader.list(d).catch(() => [])));
      for (const [k, entries] of lists.entries()) {
        for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
          if (listed >= CONTEXT_FILES_MAX_LISTED) break;
          if (e.type === "dir" && !e.name.startsWith(".") && !SKIPPED.has(e.name)) next.push(`${dirs[k]!}/${e.name}`);
          else if (e.type === "file" && !e.name.startsWith(".")) out.push(`${dirs[k]!}/${e.name}`);
          else continue;
          listed++;
        }
      }
    }
    level = next;
  }
  return out;
}

/** Per reader and folder: the names last listed, and when. Only a copy: another worker lists for itself. */
const listedNames = new WeakMap<ContextReader, Map<string, { at: number; files: Promise<string[]> }>>();

/**
 * The files of `contexts` whose context name and path hold every word of `q` (case-insensitive; an empty `q`: the files
 * nearest the top), at most CONTEXT_FILES_MAX_ROWS: a match in the file's own name first. Names only, no file is read;
 * a credential file is left out (secret-guard.ts).
 */
export async function contextFiles(unguarded: ContextReader, scanner: Pick<EgressScanner, "scan" | "redact">, contexts: readonly ContextEntry[], q: string, now: Date): Promise<{ context: string; path: string }[]> {
  const reader = guardedReader(unguarded, scanner);
  const kept = listedNames.get(reader) ?? new Map<string, { at: number; files: Promise<string[]> }>();
  listedNames.set(reader, kept);
  // NFC: macOS gives some names in decomposed letters, so a Korean name typed whole would never match.
  const plain = (s: string) => s.normalize("NFC").toLowerCase();
  const words = plain(q).split(/\s+/).filter(Boolean);
  const named: { context: string; path: string }[] = [], under: typeof named = [];
  for (const c of contexts) {
    let names = kept.get(c.path);
    if (names === undefined || now.getTime() - names.at >= CONTEXT_FILES_KEEP_MS) kept.set(c.path, (names = { at: now.getTime(), files: namesOf(reader, c.path) }));
    for (const file of await names.files) {
      const path = relativeTo(file, c.path), whole = plain(`${c.name}/${path}`), name = whole.slice(whole.lastIndexOf("/") + 1);
      if (words.every((w) => name.includes(w))) named.push({ context: c.name, path });
      else if (words.every((w) => whole.includes(w))) under.push({ context: c.name, path });
    }
  }
  return [...named, ...under].slice(0, CONTEXT_FILES_MAX_ROWS);
}

/** NFC and lower case, as contextFiles reads a query: macOS gives some names in decomposed letters. */
const plainText = (s: string): string => s.normalize("NFC").toLowerCase();

/** The words of `words` (distinct) that `unit` holds. */
const wordsIn = (words: readonly string[], unit: string): number => new Set(words.filter((w) => unit.includes(w))).size;

/**
 * How well `units` (the path and the lines, in plain text) hold the query: 1 the exact phrase is in one unit, 2 all words
 * are in one unit, 3 more than half of the distinct words (at least 2) are in the units together, null none.
 */
function tierIn(words: readonly string[], phrase: string, units: readonly string[]): 1 | 2 | 3 | null {
  if (words.length === 0) return null;
  if (units.some((u) => u.includes(phrase))) return 1;
  const distinct = new Set(words).size;
  if (units.some((u) => wordsIn(words, u) === distinct)) return 2;
  const all = new Set(words.filter((w) => units.some((u) => u.includes(w)))).size;
  return distinct >= 2 && all * 2 > distinct ? 3 : null;
}

/** The index of the line that best shows a match of `tier`: the one with the phrase, all words or most words; a heading first. */
function bestLine(words: readonly string[], phrase: string, lines: readonly string[], tier: number): number {
  const score = (l: string): number => tier === 1 ? Number(l.includes(phrase)) : tier === 2 ? Number(wordsIn(words, l) === new Set(words).size) : wordsIn(words, l);
  let best = -1, bestScore = 0;
  for (const [i, l] of lines.entries()) {
    const s = score(l) * 2 + (l.startsWith("#") ? 1 : 0);
    if (score(l) > 0 && s > bestScore) { best = i; bestScore = s; }
  }
  return best;
}

/** The one answer for a file that is missing, outside its context, a credential file or not text: which of them it is stays unsaid. */
const NO_FILE = fail("not_found", "No file the chat can read is at this path of the context: it is missing, outside the context, not text, or a kind of file that holds credentials.");

/** The real path of `rel` in `c`, or null: missing, denied, or outside the context once symlinks are resolved. */
async function inside(reader: ContextReader, c: ContextEntry, rel: string): Promise<string | null> {
  const real = await reader.realpath(normalize(`${c.path}/${rel}`));
  return real !== null && isUnder(normalize(real), c.path) ? real : null;
}

/**
 * context_search and context_read over `contexts` (the enabled ones), read-only: none when the list is empty. Each
 * result names the context and the file's path in it. Every read goes through guardedReader (secret-guard.ts), so a
 * search and a cut see a file's text without its secrets; the chat scans every result too (channel tool_result).
 */
export function contextTools(contexts: readonly ContextEntry[], unguarded: ContextReader, scanner: Pick<EgressScanner, "scan" | "redact">): ChatTool[] {
  if (contexts.length === 0) return [];
  const reader = guardedReader(unguarded, scanner);
  const names = contexts.map((c) => c.name);
  const named = (args: unknown): ContextEntry[] | null => {
    const n = arg(args, "context");
    return n === null ? [...contexts] : contexts.filter((c) => c.name === n).length > 0 ? contexts.filter((c) => c.name === n) : null;
  };
  return [
    {
      name: "context_search",
      read_only: true,
      description: `Searches the owner's context folders (${names.join(", ")}) for files whose path or text holds the words of the query, case-insensitive: `
        + `the exact phrase first, then all words on one line or in the path, then most of the words; a match in the path or a heading ranks above body text. `
        + `Answers at most ${CONTEXT_SEARCH_MAX_HITS} hits, best first, each with its context, path and best line. Skips .git, node_modules and hidden folders.`,
      input_schema: {
        type: "object",
        properties: { query: { type: "string", description: "The words to find." }, context: { type: "string", description: "Only this context; absent: every one." } },
        required: ["query"], additionalProperties: false,
      },
      async call(args) {
        const query = arg(args, "query");
        if (query === null) return fail("bad_args", "query must be a non-empty string");
        const within = named(args);
        if (within === null) return fail("not_found", `No context ${arg(args, "context")}; the contexts are ${names.join(", ")}.`);
        const words = plainText(query).split(/\s+/).filter(Boolean);
        const phrase = words.join(" ");
        const ranked: { hit: ContextHit; tier: number; rank: number }[] = [];
        for (const c of within) {
          for (const file of await filesOf(reader, c.path)) {
            const path = relativeTo(file, c.path);
            if (tierIn(words, phrase, [plainText(path)]) === 1) { ranked.push({ hit: { context: c.name, path }, tier: 1, rank: 0 }); continue; }
            const real = await reader.realpath(file);
            if (real === null || !isUnder(normalize(real), c.path)) continue;
            const text = await reader.read(real).catch(() => "");
            if (text.includes("\u0000")) continue;
            const lines = text.split("\n");
            const folded = lines.map(plainText);
            const strong = [plainText(path), ...folded.filter((l) => l.startsWith("#"))];
            const tier = tierIn(words, phrase, [plainText(path), ...folded]);
            if (tier === null) continue;
            // A path or heading match ranks above body text; a path that holds the match itself has no line to show.
            const rank = tierIn(words, phrase, strong) === tier ? 0 : 1;
            const at = tierIn(words, phrase, [plainText(path)]) === tier ? -1 : bestLine(words, phrase, folded, tier);
            ranked.push({ hit: at < 0 ? { context: c.name, path } : { context: c.name, path, line: at + 1, text: lines[at]!.trim().slice(0, LINE_MAX) }, tier, rank });
          }
        }
        ranked.sort((a, b) => a.tier - b.tier || a.rank - b.rank); // stable: walk order within a rank
        const hits = ranked.slice(0, CONTEXT_SEARCH_MAX_HITS).map((r) => r.hit);
        const more = ranked.length > CONTEXT_SEARCH_MAX_HITS;
        return { ok: true, content: { query, hits, ...(more && { more: true }) } };
      },
    },
    {
      name: "context_read",
      read_only: true,
      description: `Reads one file of an owner's context folder (${names.join(", ")}) by its path in the context, as context_search gives it; `
        + `answers its first ${CONTEXT_READ_MAX_CHARS} characters. A path that resolves outside the context is refused.`,
      input_schema: {
        type: "object",
        properties: { context: { type: "string", description: "The context's name." }, path: { type: "string", description: "The file's path in the context." } },
        required: ["context", "path"], additionalProperties: false,
      },
      async call(args) {
        const name = arg(args, "context"), rel = arg(args, "path");
        if (name === null) return fail("bad_args", "context must be a non-empty string");
        if (rel === null) return fail("bad_args", "path must be a non-empty string");
        const c = contexts.find((x) => x.name === name);
        if (!c) return fail("not_found", `No context ${name}; the contexts are ${names.join(", ")}.`);
        const file = await inside(reader, c, rel), text = file === null ? null : await reader.read(file).catch(() => null);
        if (file === null || text === null) return NO_FILE;
        const cut = text.length > CONTEXT_READ_MAX_CHARS;
        const path = relativeTo(normalize(file), c.path);
        return { ok: true, content: { context: c.name, path, text: text.slice(0, CONTEXT_READ_MAX_CHARS), ...(cut && { truncated: true, total_chars: text.length }) } };
      },
    },
  ];
}
