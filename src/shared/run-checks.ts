// Running the pre-push checks in a sandbox (design §4): a helper over the Sandbox contract, used by the worker's
// runs and the controller's red-main check. Test selection stays in src/core/checks.ts.

import type { ExecResult, Sandbox, SandboxHandle } from "./sandbox.js";
import { CHECK_TAIL_CHARS, REDACTED, exitText, ranFields, redact, type CheckResult, type CheckRound, type GateEntry } from "./checks.js";
import { MAX_FAILING_TESTS, failingTestsAndSuites, stripAnsi } from "./output-summary.js";

/**
 * Runs `commands` in order, each in its own folder (a `{ dir, argv }` entry: `dir`; a plain argv: the run folder; both
 * inside `cwd` when it is given), each with `env` and the run timeout, without a shell, and stops at the first failure.
 * Output is redacted before it is kept: `redact` lists values that must never leave the worker.
 */
export async function runChecks(o: {
  sandbox: Sandbox;
  handle: SandboxHandle;
  commands: readonly GateEntry[];
  env: Record<string, string>;
  timeout_ms: number;
  signal: AbortSignal;
  redact: readonly string[];
  /** The folder every command's folder is in, relative to the run folder; absent: the run folder itself. */
  cwd?: string;
  /** Called after each command finishes, with any outcome (a progress mark for the worker's check round). */
  on_command?: () => void;
}): Promise<CheckRound> {
  const results: CheckResult[] = [];
  for (const entry of o.commands) {
    const ran = ranFields(entry);
    const dir = ran.dir;
    const cwd = dir === undefined ? o.cwd : o.cwd === undefined ? dir : `${o.cwd}/${dir}`;
    let r: ExecResult;
    try {
      r = await o.sandbox.exec(o.handle, [...ran.command], {
        env: o.env, timeout_ms: o.timeout_ms, signal: o.signal, ...(cwd === undefined ? {} : { cwd }),
      });
    } catch (err) {
      o.on_command?.();
      const why = redact(err instanceof Error ? err.message : "unknown", o.redact).slice(0, 300);
      const failed = { ...ran, ok: false, how: `could not run: ${why}`, tail: "" };
      results.push(failed);
      return { results, failed };
    }
    o.on_command?.();
    if (o.signal.aborted) return { results, failed: null };
    if (r.exit_code === 0 && !r.timed_out) {
      results.push({ ...ran, ok: true, how: "passed", tail: "" });
      continue;
    }
    // The whole output is redacted before it is cut, so a value cut in half at the tail's start cannot slip through.
    const whole = redact(stripAnsi(`${r.stdout}${r.stderr}`), o.redact);
    // The names come from the whole output: the failing step can sit before the tail.
    const names = failingTestsAndSuites(whole, MAX_FAILING_TESTS);
    const failed = { ...ran, ok: false, how: exitText(r), tail: cutTail(whole, o.redact), ...(names.length > 0 ? { failing_tests: names } : {}) };
    results.push(failed);
    return { results, failed };
  }
  return { results, failed: null };
}

/**
 * The last CHECK_TAIL_CHARS of already redacted text. If the cut leaves the end of a redacted value at the
 * start (the value began before the cut), that piece is redacted too; pieces under 3 characters are left.
 */
function cutTail(text: string, values: readonly string[]): string {
  if (text.length <= CHECK_TAIL_CHARS) return text;
  const tail = text.slice(-CHECK_TAIL_CHARS);
  for (const v of values) {
    for (let k = v.length - 1; k >= 3; k--) {
      if (tail.startsWith(v.slice(-k))) return `${REDACTED}${tail.slice(k)}`;
    }
  }
  return tail;
}
