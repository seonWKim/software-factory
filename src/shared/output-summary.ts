// Pure helpers that turn a command's or agent's raw output into what a person reads first (issue #229): no
// terminal colour codes, the first error line, the failing test names (with their first error line, for a CI log) and failed suites.

// CSI sequences (colours, cursor moves) and OSC sequences (titles, links) a terminal would interpret.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** `text` without terminal escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

const ERROR_LINE = /\b(?:[A-Z][A-Za-z]*Error|error TS\d+|Error:|ERR!|FAIL|failed|fatal:|MODULE_NOT_FOUND)\b/;

/** The first line that names an error, trimmed and at most 300 characters; null when none does. */
export function firstErrorLine(text: string): string | null {
  for (const line of stripAnsi(text).split("\n")) {
    const t = line.trim();
    if (t && ERROR_LINE.test(t)) return t.length > 300 ? `${t.slice(0, 299)}…` : t;
  }
  return null;
}

/** A CI log line's leading timestamp (a CI service may write one before every line). */
const LOG_TIME = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
/** A line naming an error: `AssertionError: ...`, `TypeError: ...`, `Error: ...`. */
const ASSERTION_LINE = /\b(?:[A-Z][A-Za-z]*)?Error\b/;
/** Characters kept of a failing test's message. */
const MESSAGE_CHARS = 300;
/** The most failing tests a check result lists. */
export const MAX_FAILING_TESTS = 10;

/** The test a vitest `FAIL  <file> > <name>` line names (its duration dropped), or null for any other line. */
function failName(line: string): string | null {
  const m = /^\s*FAIL\s+(\S+\.test\.tsx?(?:\s+>\s+.+)?)\s*$/.exec(line);
  return m ? m[1]!.replace(/\s+\d+ms$/, "").trim() : null;
}

/** The tests a vitest run reports as failed (`FAIL  <file> > <name>`), in order, each once, at most `max`. */
export function failingTests(text: string, max = 5): string[] {
  const names: string[] = [];
  for (const line of stripAnsi(text).split("\n")) {
    const name = failName(line);
    if (name === null) continue;
    if (!names.includes(name)) names.push(name);
    if (names.length === max) break;
  }
  return names;
}

/**
 * The test a Gradle `<class> > <method> FAILED` line names (`<class> > <method>`; a nested class adds its own
 * `> <name>`), or null for any other line. Gradle's task line (`> Task :test FAILED`) starts with `>`, so is not one.
 */
function gradleFailName(line: string): string | null {
  const m = /^\s*([A-Za-z_$][\w$.]*\s+>\s+.+?)\s+FAILED\s*$/.exec(line);
  return m ? m[1]! : null;
}

/**
 * The test a node test runner failure line names: spec `✖ <name> (1.2ms)` or TAP `not ok <n> - <name>`; null for any
 * other line. A `✖` line counts only with the duration node's spec reporter prints, so the summary heading
 * `✖ failing tests:` and other tools' `✖` lines (ESLint's `✖ 3 problems (3 errors, 0 warnings)`) are not tests.
 */
function nodeFailName(line: string): string | null {
  const m = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s*$/.exec(line) ?? /^\s*not ok\s+\d+\s+-\s+(.+?)(?:\s+#.*)?\s*$/.exec(line);
  return m?.[1]?.trim() || null;
}

/** The file a vitest `FAIL  <file> [ <file> ]` line names: a suite that failed before its tests ran; null for any other line. */
function failedSuite(line: string): string | null {
  const m = /^\s*FAIL\s+(\S+\.test\.tsx?)\s+\[\s*\S+\s*\]\s*$/.exec(line);
  return m ? m[1]! : null;
}

/** `line`, trimmed, without a plain `Error: ` prefix, at most MESSAGE_CHARS characters. */
function messageOf(line: string): string {
  const t = line.trim().replace(/^Error:\s*/, "");
  return t.length > MESSAGE_CHARS ? `${t.slice(0, MESSAGE_CHARS - 1)}…` : t;
}

/**
 * The tests and suites a vitest, Gradle or node test runner run reports as failed, in output order, each once, at most `max` in total: a
 * failed vitest test as `<file> > <name>`, a failed Gradle test as `<class> > <method>`, a failed vitest suite (a file
 * that failed before its tests ran) as `<file> > (suite failed)`, followed by `: <first error line>` when a line under
 * it names an error before the next `FAIL` line or `⎯` separator.
 */
export function failingTestsAndSuites(text: string, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let open: number | null = null;
  let openIsNode = false;
  for (const line of stripAnsi(text).split("\n")) {
    const node = nodeFailName(line);
    const test = failName(line) ?? gradleFailName(line) ?? node;
    const suite = test === null ? failedSuite(line) : null;
    if (test !== null || suite !== null) {
      open = null;
      const key = test ?? `${suite} > (suite failed)`;
      if (seen.has(key)) {
        // Node's spec reporter repeats a failed test in its summary, where the error sits under it.
        if (node !== null && out.includes(key)) {
          open = out.indexOf(key);
          openIsNode = true;
        }
        continue;
      }
      if (out.length === max) break;
      seen.add(key);
      out.push(key);
      if (suite !== null || node !== null) {
        open = out.length - 1;
        openIsNode = node !== null;
      }
      continue;
    }
    if (open === null) continue;
    const t = line.trim();
    if (t.startsWith("⎯")) open = null;
    else if (ASSERTION_LINE.test(t) || (openIsNode && /^error:\s/.test(t))) {
      out[open] = `${out[open]}: ${messageOf(openIsNode ? tapErrorValue(t) : t)}`;
      open = null;
    }
  }
  return out;
}

/** A TAP `error: '...'` line's value without its quotes; any other line as it is. */
function tapErrorValue(t: string): string {
  const quoted = /^error:\s*(['"])/.exec(t);
  if (quoted === null) return t.replace(/^error:\s*/, "");
  const rest = t.slice(quoted[0].length);
  return rest.endsWith(quoted[1]!) ? rest.slice(0, -1) : rest;
}

/** A failing test and the first error line under its `FAIL` line (null when it has none). */
interface FailingTest {
  test: string;
  message: string | null;
}

/**
 * The tests a vitest run in a CI job's log reports as failed (design 05-ci-gate): each `FAIL` line's test once, in
 * order, at most `max`, with the first line naming an error under its first `FAIL` line (trimmed, at most 300
 * characters), up to the next `FAIL` line or vitest's `⎯` separator. Log timestamps and terminal codes are dropped.
 */
export function failingTestDetails(text: string, max: number): FailingTest[] {
  const out: FailingTest[] = [];
  let open: FailingTest | null = null;
  for (const raw of stripAnsi(text).split("\n")) {
    const line = raw.replace(LOG_TIME, "");
    const name = failName(line);
    if (name !== null) {
      if (out.some((t) => t.test === name)) {
        open = null;
        continue;
      }
      if (out.length === max) break;
      open = { test: name, message: null };
      out.push(open);
      continue;
    }
    if (!open) continue;
    const t = line.trim();
    if (t.startsWith("⎯")) open = null;
    else if (ASSERTION_LINE.test(t)) {
      open.message = t.length > MESSAGE_CHARS ? `${t.slice(0, MESSAGE_CHARS - 1)}…` : t;
      open = null;
    }
  }
  return out;
}
