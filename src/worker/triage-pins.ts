import { isCovered } from "../shared/policy.js";
import { isRecord } from "../shared/is-record.js";

// Tests that pin a change (design 04-triage): the base test files holding a string the spec quotes (2026-11-25), and the
// ones that import a changed module or assert on a list or count it shrinks or grows (2026-11-30).

/** A double-quoted string of at least this many characters names text a base test may assert. */
export const MIN_PIN_CHARS = 4;

// Every quoted string, short ones too, so a short one's closing quote never opens the next; the length is checked after.
const QUOTED = /"([^"\n]*)"/g;

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The distinct double-quoted strings of four or more characters in `text`, in order: the pin rule. */
export function pinStrings(text: string): string[] {
  return [...new Set([...text.matchAll(QUOTED)].map((m) => m[1]!).filter((s) => s.trim().length >= MIN_PIN_CHARS))];
}

/**
 * The pin strings of `text` (a test file) that a removed line of `diff` (`git diff -U0` output: a line starting with
 * `-`, not `---`) contains, in order. Empty: the file quotes no text the diff removed (design 04-pre-push-gates).
 */
export function removedPins(text: string, diff: string): string[] {
  const removed = diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).map((l) => l.slice(1));
  return removed.length === 0 ? [] : pinStrings(text).filter((s) => removed.some((l) => l.includes(s)));
}

/** The distinct double-quoted strings of four or more characters in an answer's problem, done criteria and desired output, in order. */
export function quotedStrings(answer: unknown): string[] {
  if (!isRecord(answer)) return [];
  const texts = [answer.problem, ...strs(answer.done_criteria), answer.desired_output].filter((t): t is string => typeof t === "string");
  return [...new Set(texts.flatMap(pinStrings))];
}

/**
 * The most tests one answer pins (owner's decision 2026-12-05). Without it a module with many exported lists pinned up to
 * MAX_PIN_TESTS per list (wi_49b92ef1: 180 files_to_change), and overlap checks then held back unrelated items.
 */
export const MAX_PIN_TESTS_TOTAL = 30;

/**
 * The answer with each pinned test file joined to `allowed_paths` (unless one covers it already) and `files_to_change`, and
 * listed as `pinned_tests`: the first MAX_PIN_TESTS_TOTAL distinct files in the order found, the number left out as
 * `pinned_skipped` (absent when none). An answer that is not an object, or no file, leaves the answer as it is.
 */
function addPinnedTests(answer: unknown, files: readonly string[]): unknown {
  if (!isRecord(answer) || files.length === 0) return answer;
  const found = [...new Set(files)];
  const pinned = found.slice(0, MAX_PIN_TESTS_TOTAL);
  const allowed = strs(answer.allowed_paths), change = strs(answer.files_to_change);
  return {
    ...answer,
    allowed_paths: [...allowed, ...pinned.filter((f) => !isCovered(f, allowed))],
    files_to_change: [...change, ...pinned.filter((f) => !change.includes(f))],
    pinned_tests: pinned,
    ...(found.length > pinned.length ? { pinned_skipped: found.length - pinned.length } : {}),
  };
}

/** A git call on the triage run's base checkout: its exit code and output (`Worker.gitRaw`). A git that cannot run reads as a failure. */
export type PinGit = (args: string[]) => Promise<{ exit_code: number | null; stdout: string }>;

/**
 * More tests than this hitting one rule for one module make it a hub (src/shared/types.ts: 383 importers): the rule then
 * adds only its tests that declare a list, or none when those are more too, so a hub change does not take half of tests/.
 * A quoted string more tests than this hold (a common word, "listed") pins none, with no list fallback.
 */
export const MAX_PIN_TESTS = 10;

/** A file triage reads as a module the change edits: a TypeScript or JavaScript source file outside tests/, not a declaration file. */
const MODULE = /^(?!tests\/)(.+)\.(?:tsx?|jsx?|mjs)$/;

/** A test that declares a list of its own: an upper-case constant set to an array of strings (`const NO_CAPABILITY = [` then a quote). An ERE for git grep. */
const DECLARES_LIST = "const [A-Z][A-Z0-9_]*(: [^=]+)? = \\[[[:space:]]*([\"'`]|$)";

/** An exported list or count of a module: an upper-case constant set to an array or a number (`UNREGISTERED`, `CEILING`). */
const EXPORTED_LIST = /^export const ([A-Z][A-Z0-9_]*)(?::[^=]+)? = (?:\[|\d)/gm;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** An ERE matching an import of `spec` (a path stem, `src/api/unregistered` or `./capabilities/tasks`) after a quote or a `/`. */
const importOf = (spec: string, lead = "[\"'/]") => `${lead}${escapeRe(spec)}(\\.[jt]sx?)?[\"']`;

/** The files a `git grep -l -z` call names; none when it matches nothing or git cannot run. */
async function grep(git: PinGit, args: string[], paths: readonly string[] = ["tests"]): Promise<string[]> {
  const r = await git(["grep", "--cached", "-l", "-z", ...args, "--", ...paths]);
  return r.exit_code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/** A base file's text from the index; null when the base has none or git cannot run. */
async function read(git: PinGit, path: string): Promise<string | null> {
  const r = await git(["show", `:${path}`]);
  return r.exit_code === 0 ? r.stdout : null;
}

/** `files` when at most MAX_PIN_TESTS, else the ones that declare a list (when those are at most MAX_PIN_TESTS), else none. */
async function unlessHub(git: PinGit, files: string[], listsOnly = false): Promise<string[]> {
  if (files.length === 0 || (!listsOnly && files.length <= MAX_PIN_TESTS)) return files;
  const lists = await grep(git, ["-E", "-e", DECLARES_LIST], files);
  return lists.length <= MAX_PIN_TESTS ? lists : [];
}

/** The `index` modules above `file` (nearest first): a barrel that imports it feeds its lists into a registry (src/api/index.ts). */
function barrelsAbove(file: string): string[] {
  const dirs = file.split("/").slice(0, -1);
  const out: string[] = [];
  for (let n = dirs.length; n > 0; n--) out.push(...["ts", "tsx"].map((ext) => `${[...dirs.slice(0, n), "index"].join("/")}.${ext}`));
  return out.filter((b) => b !== file);
}

/**
 * The base tests that pin a changed module `file` beyond its text (design 04-triage, 2026-11-30), in order: the tests that
 * import it (import graph), the tests that name one of its exported lists or counts, and the tests that import an index
 * module above it that imports it and declare a list of their own (a registry the change grows or shrinks). Each rule,
 * the exported-list one for each name, keeps to MAX_PIN_TESTS (unlessHub).
 */
async function moduleTests(git: PinGit, file: string): Promise<string[]> {
  const stem = MODULE.exec(file)?.[1];
  if (stem === undefined) return [];
  const out = await unlessHub(git, await grep(git, ["-E", "-e", importOf(stem)]));
  const text = await read(git, file);
  for (const name of new Set([...(text ?? "").matchAll(EXPORTED_LIST)].map((m) => m[1]!))) {
    out.push(...(await unlessHub(git, await grep(git, ["-w", "-F", "-e", name]))));
  }
  for (const barrel of barrelsAbove(file)) {
    const index = await read(git, barrel);
    const dir = barrel.slice(0, barrel.lastIndexOf("/"));
    if (index === null || !new RegExp(importOf(`./${stem.slice(dir.length + 1)}`, "[\"']")).test(index)) continue;
    out.push(...(await unlessHub(git, await grep(git, ["-E", "-e", importOf(barrel.replace(/\.tsx?$/, ""))]), true)));
  }
  return out;
}

/**
 * The answer with the base tests that pin it, from `git` on the triage run's base checkout (no clone): the test files
 * under tests/ holding one of its quoted strings (`quotedStrings`, a fixed-string git grep; none for a string more than
 * MAX_PIN_TESTS hold, a common word), then for each module in `files_to_change` the tests that import it or assert on its
 * lists or counts (`moduleTests`). At most MAX_PIN_TESTS_TOTAL, in that order (`addPinnedTests`).
 */
export async function pinTests(answer: unknown, git: PinGit): Promise<unknown> {
  const files: string[] = [];
  for (const text of quotedStrings(answer)) {
    const hits = await grep(git, ["-F", "-e", text]);
    if (hits.length <= MAX_PIN_TESTS) files.push(...hits);
  }
  for (const file of isRecord(answer) ? strs(answer.files_to_change) : []) files.push(...(await moduleTests(git, file)));
  return addPinnedTests(answer, files);
}
