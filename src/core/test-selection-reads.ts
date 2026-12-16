// The read scan of test selection: which test reads which tracked file or folder by a path it names, from `git grep` output.

import type { TrustedGit } from "../shared/pre-push.js";
import { fold, folderOf, isTest } from "./test-selection-graph.js";

/** The read calls whose first argument names a path a test reads (the read rule). POSIX ERE for git grep; READ_CALL is the same in JS. */
export const READ_PATTERN = "(readFileSync|readFile|readdirSync|readdir|existsSync|glob)[[:space:]]*\\(";
const READ_CALL = /\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|glob)\s*\(/g;
/** The lines the read scan keeps: the read calls and the const bindings a path may name. */
export const READ_LINES = `${READ_PATTERN}|const[[:space:]]`;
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
export async function linkLiteralReads(git: TrustedGit, grep: string, known: ReadonlySet<string>, by: Readers): Promise<string[]> {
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
export async function grepOrNone(git: TrustedGit, args: string[]): Promise<string> {
  try {
    return await git(["grep", ...args]);
  } catch {
    return "";
  }
}
