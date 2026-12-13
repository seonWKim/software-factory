import type { TestSelectionConfig } from "../shared/checks.js";
import type { TrustedGit } from "../shared/pre-push.js";

// Test selection (design 04-pre-push-gates, test tiers, owner decision 2026-12-05): a build's checks (the implement
// run's rounds, its Stop check and the interactive finish) and the merge check run the test command on the test files
// that can reach the diff's changed files, plus the always-run list. A test that reads a file or folder by a literal
// path reaches what it reads (the read rule, decided 2026-11-23); one whose read paths are all variables reaches the
// paths its string literals name, and is always picked when they name none (decided 2026-12-13). A changed file on the
// full list (`full`, global files such as package.json) or a hub runs the whole command, except at the Stop check, which never goes full (`goWhole:
// false`, decided 2026-12-07): there such a file is walked like any other. The full suite runs on main after merges, in batches
// (design 03-risk, batched full suite), so a test this graph cannot see is caught there.

/** Full: the whole test command, and why. Otherwise the test files (and always-run prefixes) to run, why, and the diff's files. */
export type TestSelection =
  | { full: true; reason: string }
  | { full: false; files: string[]; reason: string; changed: string[]; reads?: ReadPick[] };

/** A test picked because it reads a changed file: the path it reads, a folder ending in `/`. */
export interface ReadPick {
  test: string;
  path: string;
}

/** The folders the import graph reads. A changed file under none of them is no source or test file (docs, config). */
const GRAPH_ROOTS = ["src/", "web/src/", "tests/"] as const;
/**
 * The full list when `repo.test_selection.full` is absent: the package files, vitest's setup files (they run before
 * every test), the test and TypeScript config. A helper under tests/helpers/ is walked like a source file instead.
 */
export const DEFAULT_FULL = ["package.json", "package-lock.json", "tests/setup/", "vitest.config.*", "tsconfig*.json"];
/** A vitest test file, as vitest.config.ts includes them. */
const isTest = (p: string) => p.startsWith("tests/") && /\.test\.tsx?$/.test(p);
const inGraph = (p: string) => GRAPH_ROOTS.some((r) => p.startsWith(r));

/**
 * The relative import specifiers git grep matches: `from "./x"`, `import "./x"`, `import("./x")`, `require("./x")`,
 * `vi.mock("./x")` and `vi.importActual<...>("./x")`; also `const X = "./x"`, the path of an `import(X)` (decided
 * 2026-12-14: wider, never narrower). POSIX ERE, so no `\s`; SPECIFIERS is the same in JS.
 */
const GREP_PATTERN = `(from|import|require|vi\\.mock|vi\\.importActual|const[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]*[[:space:]]*=)(<[^>]*>)?[[:space:]]*\\(?[[:space:]]*["']\\.\\.?/[^"']*["']`;
const SPECIFIERS = /(?:from|import|require|vi\.mock|vi\.importActual|const\s+[A-Za-z_$][\w$]*\s*=)(?:<[^>]*>)?\s*\(?\s*["'](\.\.?\/[^"']*)["']/g;
/** A type-only statement (`import type`, `export type`): no runtime edge. The full typecheck covers it (RFC 0023 §3). */
const TYPE_ONLY = /^\s*(?:import|export)\s+type\b/;

/** The full-list rule a changed file hits, as the reason; null when it hits none. */
export function fullReason(path: string, cfg: TestSelectionConfig): string | null {
  if (cfg.hubs.includes(path)) return `full: hub file ${path} changed`;
  const hit = cfg.full.find((f) => matchesFull(f, path));
  return hit === undefined ? null : `full: global file ${path} changed (full list: ${hit})`;
}

/**
 * Whether `path` is on a full-list entry: an entry ending in `/` is a folder prefix; an entry with `*` is a pattern
 * where `*` matches within one path segment; any other is that file. An entry with no `/` matches at the root only.
 */
export function matchesFull(entry: string, path: string): boolean {
  if (entry.endsWith("/")) return path.startsWith(entry);
  if (!entry.includes("*")) return path === entry;
  const re = new RegExp(`^${entry.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  return re.test(path);
}

const folderOf = (file: string) => file.split("/").slice(0, -1).join("/");

/** Repo-relative paths joined, `.` and `..` segments folded (core/ imports no node: module); null when it leaves the repository. */
function fold(paths: readonly string[]): string | null {
  const parts: string[] = [];
  for (const seg of paths.join("/").split("/")) {
    if (seg === "..") {
      if (parts.pop() === undefined) return null;
    } else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

/** The tracked file `spec` names from `from`, trying the TypeScript sources a `.js` specifier stands for; null when none. */
function resolveSpecifier(from: string, spec: string, known: ReadonlySet<string>): string | null {
  const target = fold([folderOf(from), spec]);
  if (target === null) return null;
  const stem = target.replace(/\.(m|c)?jsx?$/, "");
  const tries = [target, `${stem}.ts`, `${stem}.tsx`, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}/index.ts`, `${target}/index.tsx`];
  return tries.find((t) => known.has(t)) ?? null;
}

/**
 * Importer lists by imported file, from `git grep -z` output (`path\0line` per line): runtime imports only, so a
 * type-only line adds no edge (the closing line of a multi-line `import type` still does: wider, never narrower).
 * Unresolved specifiers are dropped.
 */
export function importersOf(grep: string, known: ReadonlySet<string>): Map<string, Set<string>> {
  const by = new Map<string, Set<string>>();
  for (const row of grep.split("\n")) {
    const [from, line] = row.split("\0");
    if (!from || line === undefined || TYPE_ONLY.test(line)) continue;
    for (const m of line.matchAll(SPECIFIERS)) {
      const to = resolveSpecifier(from, m[1]!, known);
      if (to === null || to === from) continue;
      const set = by.get(to) ?? new Set<string>();
      set.add(from);
      by.set(to, set);
    }
  }
  return by;
}

/** The read calls whose first argument names a path a test reads (the read rule). POSIX ERE for git grep; READ_CALL is the same in JS. */
const READ_PATTERN = "(readFileSync|readFile|readdirSync|readdir|existsSync|glob)[[:space:]]*\\(";
const READ_CALL = /\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|glob)\s*\(/g;
/** The lines the read scan keeps: the read calls and the const bindings a path may name. */
const READ_LINES = `${READ_PATTERN}|const[[:space:]]`;
const BINDING = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=(?!=)/g;
const CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The expression starting at `at` up to the first `,`, `;` or unmatched closing bracket outside strings and brackets, and where it ends. */
function expressionAt(text: string, at: number): { expr: string; end: number } {
  const open: string[] = [];
  let i = at;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const close = text.indexOf(c, i + 1);
      i = close === -1 ? text.length : close;
    } else if (CLOSE[c]) open.push(CLOSE[c]);
    else if (open.length > 0 && c === open.at(-1)) open.pop();
    else if (open.length === 0 && (c === "," || c === ";" || c === ")" || c === "]" || c === "}")) break;
  }
  return { expr: text.slice(at, i).trim(), end: i };
}

/** The arguments of a call whose `(` is at `at`, when its `)` closes the text; null otherwise. */
function callArgs(text: string, at: number): string[] | null {
  const args: string[] = [];
  let i = at + 1;
  for (;;) {
    const { expr, end } = expressionAt(text, i);
    if (expr !== "") args.push(expr);
    if (text[end] !== ",") return text[end] === ")" && text.slice(end + 1).trim() === "" ? args : null;
    i = end + 1;
  }
}

/**
 * The repo-relative paths an expression in `file` names: a string literal (from the repository root, where the tests
 * run), `import.meta.dirname` (the file's folder), `join(...)`/`resolve(...)` of these, `new URL("<literal>",
 * import.meta.url)`, `fileURLToPath(import.meta.url)` (the file) or `dirname(...)` of one, or a const of `file` bound to one (every binding of the name: wider,
 * never narrower). Empty for anything else, a variable or an expression not built from literals.
 */
function pathsOf(expr: string, file: string, bindings: ReadonlyMap<string, string[]>, depth = 0): string[] {
  if (depth > 8) return [];
  const lit = /^(["'`])([^"'`\\$]*)\1$/.exec(expr);
  if (lit) return lit[2]!.startsWith("/") ? [] : [lit[2]!];
  if (expr === "import.meta.dirname") return [folderOf(file)];
  if (expr === "import.meta.url") return [file];
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) return (bindings.get(expr) ?? []).flatMap((e) => pathsOf(e, file, bindings, depth + 1));
  const call = /^(?:(?:path|posix)\.)?(join|resolve|dirname|fileURLToPath|new URL)\s*\(/.exec(expr);
  const args = call ? callArgs(expr, call[0].length - 1) : null;
  if (!call || !args || args.length === 0) return [];
  if (call[1] === "fileURLToPath") return args.length === 1 ? pathsOf(args[0]!, file, bindings, depth + 1) : [];
  if (call[1] === "dirname") return args.length === 1 ? pathsOf(args[0]!, file, bindings, depth + 1).map((p) => `${p}/..`) : [];
  if (call[1] === "new URL") {
    const rel = /^(["'`])([^"'`\\$]*)\1$/.exec(args[0]!);
    return rel && args[1] === "import.meta.url" && !rel[2]!.startsWith("/") ? [`${folderOf(file)}/${rel[2]}`] : [];
  }
  let joined = [""];
  for (const a of args) {
    const each = pathsOf(a, file, bindings, depth + 1);
    joined = joined.flatMap((j) => each.map((p) => (j === "" ? p : `${j}/${p}`))).slice(0, 64);
  }
  return joined;
}

/** Lines by file from `git grep -z` output (`path\0line` per line). */
function linesByFile(grep: string): Map<string, string[]> {
  const lines = new Map<string, string[]>();
  for (const row of grep.split("\n")) {
    const [from, line] = row.split("\0");
    if (!from || line === undefined) continue;
    const of = lines.get(from);
    if (of) of.push(line);
    else lines.set(from, [line]);
  }
  return lines;
}

/** The paths the read calls among `text`, lines of `file`, name (pathsOf); empty when every call's path is a variable. */
function readPaths(text: readonly string[], file: string): string[] {
  const bindings = new Map<string, string[]>();
  for (const line of text) {
    for (const m of line.matchAll(BINDING)) bindings.set(m[1]!, [...(bindings.get(m[1]!) ?? []), expressionAt(line, m.index + m[0].length).expr]);
  }
  return text.flatMap((line) => [...line.matchAll(READ_CALL)].flatMap((m) => pathsOf(expressionAt(line, m.index + m[0].length).expr, file, bindings)));
}

/**
 * The tracked files the path `raw` reads, and the path it names (a folder ends in `/`): the file, every file under the
 * folder, or every file under the folder before a glob's first pattern segment. None for the repository root, a path
 * outside it or an untracked one.
 */
function trackedReads(raw: string, known: ReadonlySet<string>): { path: string; files: string[] } {
  const segs = raw.split("/");
  const magic = segs.findIndex((s) => /[*?[{]/.test(s));
  const path = fold(magic === -1 ? segs : segs.slice(0, magic));
  if (!path) return { path: "", files: [] };
  if (known.has(path)) return { path, files: [path] };
  return { path: `${path}/`, files: [...known].filter((f) => f.startsWith(`${path}/`)) };
}

type Readers = Map<string, Map<string, string>>;

/** Links `from` as a reader of every other tracked file `raw` reads; whether there is one. The first path linked to a file stays. */
function linkReads(by: Readers, from: string, raw: string, known: ReadonlySet<string>): boolean {
  const { path, files } = trackedReads(raw, known);
  const others = files.filter((f) => f !== from);
  for (const file of others) {
    const set = by.get(file) ?? new Map<string, string>();
    if (!set.has(from)) set.set(from, path);
    by.set(file, set);
  }
  return others.length > 0;
}

/**
 * Reader lists by read file, each with the path its reader names (a folder ending in `/`), from `git grep -z` output
 * of the files under tests/ that make a read call (trackedReads says which files a path reads).
 */
export function readersOf(grep: string, known: ReadonlySet<string>): Readers {
  const by: Readers = new Map();
  for (const [from, text] of linesByFile(grep)) for (const raw of readPaths(text, from)) linkReads(by, from, raw, known);
  return by;
}

/** A quote and the plain literal it opens. The literal is not consumed, so an apostrophe in text cannot shift the pairs after it. */
const LITERAL = /(["'`])(?=([^"'`\\$]+)\1)/g;

/**
 * The test files that make a read call and whose every read call names no path the scan can work out (a helper's
 * parameter, a variable): each is linked in `by` to the tracked files and folders its string literals name. Returns
 * the ones with no such literal, which may read anything.
 */
async function linkLiteralReads(git: TrustedGit, grep: string, known: ReadonlySet<string>, by: Readers): Promise<string[]> {
  const unresolved = [...linesByFile(grep)]
    .filter(([file, text]) => isTest(file) && text.some((line) => line.search(READ_CALL) !== -1) && readPaths(text, file).length === 0)
    .map(([file]) => file);
  if (unresolved.length === 0) return [];
  const quoted = linesByFile(await grepOrNone(git, ["-z", "-I", "-E", "[\"'`]", "--", ...unresolved]));
  return unresolved.filter((file) => {
    const literals = new Set((quoted.get(file) ?? []).flatMap((line) => [...line.matchAll(LITERAL)].map((m) => m[2]!)));
    let named = false;
    for (const l of literals) if (!l.startsWith("/") && linkReads(by, file, l, known)) named = true;
    return !named;
  });
}

/** `git grep` output, or "" when nothing matches (git grep exits 1). */
async function grepOrNone(git: TrustedGit, args: string[]): Promise<string> {
  try {
    return await git(["grep", ...args]);
  } catch {
    return "";
  }
}

/**
 * The test files the `changed` files reach in the tree `git` reads, and the reads among them: each changed test file,
 * each importer walk (a test importer is picked, a hub is neither picked nor walked, any other is walked further) and
 * each changed file's readers under tests/ (readersOf, linkLiteralReads). selectTests and the merge queue's base-move
 * rule share it. `any_read` lists the tests that may read anything, whatever changed: never part of `tests`, because
 * they are in every selection, so the base-move rule would otherwise re-check after every base move.
 */
export async function reachedTests(git: TrustedGit, changed: readonly string[], cfg: TestSelectionConfig): Promise<{ tests: string[]; reads: ReadPick[]; any_read: string[] }> {
  const sources = changed.filter(inGraph);
  const all = (await git(["ls-files", "-z"])).split("\0").filter(Boolean);
  const tracked = new Set(all.filter(inGraph));
  // A deleted file is no longer tracked, yet its importers and readers still name it.
  const known = new Set([...tracked, ...sources]);
  const importers = sources.length === 0 ? new Map<string, Set<string>>() : importersOf(await grepOrNone(git, ["-z", "-I", "-E", GREP_PATTERN, "--", ...GRAPH_ROOTS]), known);
  // The read scan: one grep lists the files under tests/ making a read call, one more returns their lines. A test
  // reads files outside the import graph too (docs/, prompts/), so every changed file's readers count.
  const reading = (await grepOrNone(git, ["-l", "-z", "-I", "-E", READ_PATTERN, "--", "tests/"])).split("\0").filter(Boolean);
  const scan = reading.length === 0 ? "" : await grepOrNone(git, ["-z", "-I", "-E", READ_LINES, "--", ...reading]);
  const readable = new Set([...all, ...changed]);
  const readers = readersOf(scan, readable);
  const any_read = await linkLiteralReads(git, scan, readable, readers);
  const picked = new Set(sources.filter((p) => isTest(p) && tracked.has(p)));
  const seen = new Set(sources);
  const queue = [...sources];
  // A read reaches only the text of the file it reads, so only a changed file's readers are picked or walked.
  const reads: ReadPick[] = [];
  for (const file of changed) {
    for (const [from, path] of readers.get(file) ?? []) {
      if (seen.has(from)) continue;
      seen.add(from);
      if (isTest(from)) {
        picked.add(from);
        reads.push({ test: from, path });
      } else if (!cfg.hubs.includes(from)) queue.push(from);
    }
  }
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const from of importers.get(next) ?? []) {
      if (seen.has(from)) continue;
      seen.add(from);
      if (isTest(from)) picked.add(from);
      else if (!cfg.hubs.includes(from)) queue.push(from);
    }
  }
  return { tests: [...picked].sort(), reads, any_read };
}

/**
 * The selection for the diff of HEAD against `baseSha` (the three-dot diff the scope gate reads; in the merge check,
 * HEAD is the merged result). A changed hub or a changed file on the full list (`cfg.full`, matchesFull): full. Otherwise each
 * changed test file is picked, and each changed file's importers are walked: a test importer is picked, a hub is
 * neither picked nor walked, any other is walked further. Each changed file's readers under tests/ (readersOf) are
 * treated the same way, named in `reads`. The tests that may read anything (`any_read`) and the always-run list are
 * added. `goWhole: false` (the Stop check) turns off the full rule: a changed hub or full-list file is then an ordinary changed file, its importers walked.
 */
export async function selectTests(git: TrustedGit, baseSha: string, cfg: TestSelectionConfig, opts: { goWhole?: boolean } = {}): Promise<TestSelection> {
  const changed = (await git(["diff", "--name-only", "-z", "--no-renames", `${baseSha}...HEAD`])).split("\0").filter(Boolean).sort();
  for (const p of opts.goWhole === false ? [] : changed) {
    const reason = fullReason(p, cfg);
    if (reason) return { full: true, reason };
  }
  const { tests: reached, reads, any_read } = await reachedTests(git, changed, cfg);
  const unnamed = any_read.filter((t) => !reached.includes(t) && !cfg.always.some((a) => t.startsWith(a)));
  const files = [...reached, ...unnamed, ...cfg.always.filter((a) => !reached.includes(a))];
  const reason = reached.length === 0 && unnamed.length === 0 && !changed.some(inGraph)
    ? `${cfg.always.length} files, no source or test file changed and no test reads a changed file: the always-run list only`
    : `${files.length} files, ${reached.length} reaching the ${changed.length} changed files, plus ${cfg.always.length} always-run${unnamed.length > 0 ? ` and ${unnamed.length} reading a path the scan cannot name` : ""}`;
  reads.sort((a, b) => (a.test < b.test ? -1 : a.test > b.test ? 1 : 0));
  return { full: false, files, reason, changed, ...(reads.length > 0 ? { reads } : {}) };
}

const repoRelative = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && !v.startsWith("/") && !v.includes("\\") && v.split("/").every((seg, i, all) => seg !== "." && seg !== ".." && (seg !== "" || i === all.length - 1));

/**
 * `repo.test_selection` (design §4, test selection): absent → nothing (every check runs whole). Otherwise an object
 * with `hubs`, a list of repo-relative files, `always`, a list of repo-relative files or prefixes (vitest path
 * filters), and optional `full`, the global files whose change runs the whole command (matchesFull; absent:
 * DEFAULT_FULL), and no other key; any other value fails startup naming the key. The selection names vitest test files after
 * `npm test --`, so with a `testCommand` whose first word is not npm (e.g. `./gradlew test`) startup fails too.
 */
export function testSelectionConfig(value: unknown, testCommand?: readonly string[]): { test_selection?: TestSelectionConfig } {
  if (value === undefined) return {};
  if (testCommand !== undefined && testCommand[0] !== "npm") {
    throw new Error(
      `repo.test_selection needs an npm test command (e.g. repo.test_command ["npm", "test"]); repo.test_command is ${JSON.stringify(testCommand)}. ` +
        "Remove repo.test_selection: a non-npm test command runs whole.",
    );
  }
  const example = '{ "hubs": ["src/compose.ts"], "always": ["tests/architecture/", "tests/boundaries.test.ts"] }';
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`repo.test_selection must be an object with hubs and always lists, e.g. ${example}`);
  const { hubs, always, full = DEFAULT_FULL, ...rest } = value as { hubs?: unknown; always?: unknown; full?: unknown };
  const extra = Object.keys(rest);
  if (extra.length > 0) throw new Error(`repo.test_selection has unknown keys ${extra.join(", ")}; valid keys: hubs, always, full`);
  if (!Array.isArray(hubs) || !hubs.every((h) => repoRelative(h) && !h.endsWith("/"))) {
    throw new Error(`repo.test_selection.hubs must be a list of repo-relative files, e.g. ["src/compose.ts"]`);
  }
  if (!Array.isArray(always) || !always.every(repoRelative)) {
    throw new Error(`repo.test_selection.always must be a list of repo-relative files or prefixes ending in /, e.g. ["tests/architecture/"]`);
  }
  if (!Array.isArray(full) || !full.every(repoRelative)) {
    throw new Error(`repo.test_selection.full must be a list of repo-relative files, folders ending in / or * patterns, e.g. ["package.json", "scripts/", "tsconfig*.json"]`);
  }
  return { test_selection: { hubs: [...hubs] as string[], always: [...always] as string[], full: [...full] as string[] } };
}

/** What a run records of its selection: whether it ran whole, the files it ran and why. */
export interface SelectionRecord {
  full: boolean;
  files: string[];
  reason: string;
}

/** A selection as a run records it (`data.test_selection`). */
export const recordOf = (s: TestSelection): SelectionRecord => ({ full: s.full, files: s.full ? [] : s.files, reason: s.reason });
