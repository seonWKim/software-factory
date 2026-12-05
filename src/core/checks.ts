// The pre-push checks (design §4, decided 2026-11-03): `repo.check_commands`, run in order before every push,
// stopping at the first failure. One list everywhere: the implement run before push and in its merge-conflict
// step, the update run on the merged branch, the resolve run after install.

import type { FactoryConfig } from "../shared/config-types.js";
import { stripAnsi } from "../shared/output-summary.js";
import { type SelectionRecord, type TestSelection, noteSelection, selectTests, selectionMode, uncovered } from "./test-selection.js";
import { REDACTED, type SelectionMode, redact } from "../shared/checks.js";
import type { TrustedGit } from "../shared/pre-push.js";

import type { RunId } from "../shared/types.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { ExecResult, Sandbox, SandboxHandle } from "../shared/sandbox.js";
import type { CheckResult, CheckRound, GateEntry } from "../shared/checks.js"; import { gateArgv, gateDir, ranEntry } from "../shared/checks.js"; import { CHECK_TAIL_CHARS, copyEntry, exitText, failingTestFiles, ranFields, withTestFiles } from "../shared/checks.js";

// The merge-check run gets it through the runner's check tools, as the other check helpers (worker/runner.ts).
export { mergeMiss } from "./test-selection.js";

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
      const why = redact(err instanceof Error ? err.message : "unknown", o.redact).slice(0, 300);
      const failed = { ...ran, ok: false, how: `could not run: ${why}`, tail: "" };
      results.push(failed);
      return { results, failed };
    }
    if (o.signal.aborted) return { results, failed: null };
    if (r.exit_code === 0 && !r.timed_out) {
      results.push({ ...ran, ok: true, how: "passed", tail: "" });
      continue;
    }
    // The whole output is redacted before it is cut, so a value cut in half at the tail's start cannot slip through.
    const whole = redact(stripAnsi(`${r.stdout}${r.stderr}`), o.redact);
    const failed = { ...ran, ok: false, how: exitText(r), tail: cutTail(whole, o.redact) };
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

/**
 * `commands` with the one whose argv equals `repo.test_command` run on the selected files only in enforce mode (appended
 * as the base rerun appends them, withTestFiles); every other command, typecheck included, runs whole, and in shadow
 * mode every command does. No `repo.test_selection`: `commands` as they are, no selection. The selection, its mode and
 * its reason go to `log` before any command runs, then one line per test picked by a read; a selection that cannot be made (git failed) is full.
 */
export async function selectedChecks(
  repo: Pick<FactoryConfig["repo"], "test_command" | "test_selection">, commands: readonly GateEntry[], git: TrustedGit, baseSha: string, log: (line: string) => void,
  mode: SelectionMode,
): Promise<{ commands: GateEntry[]; selection: TestSelection | null }> {
  const same = (c: GateEntry) => isTestCommand(repo.test_command, c);
  if (!repo.test_selection || !commands.some(same)) return { commands: commands.map(copyEntry), selection: null };
  let s: TestSelection;
  try {
    s = await selectTests(git, baseSha, repo.test_selection);
  } catch (err) {
    s = { full: true, reason: `full: the selection failed: ${err instanceof Error ? err.message : "unknown"}`.slice(0, 300) };
  }
  log(`test selection (${mode}): ${s.reason}${s.full ? "" : `: ${s.files.join(" ")}`}`);
  for (const r of s.full ? [] : (s.reads ?? [])) log(`test selection (${mode}): ${r.test} reads ${r.path}`);
  return { commands: commands.map((c) => (same(c) && !s.full && mode === "enforce" ? withTestFiles(c, s.files) : copyEntry(c))), selection: s };
}

/** Whether `c` is `repo.test_command` itself, `extra` arguments after it allowed: a plain argv only (a folder entry is another command). */
function isTestCommand(test: readonly string[], c: GateEntry, extra = false): boolean {
  return gateDir(c) === undefined && (extra || gateArgv(c).length === test.length) && test.every((a, i) => gateArgv(c)[i] === a);
}

/**
 * One check before push's test selection (design §4, shadow mode), for the implement run's rounds and the interactive
 * finish: the project's stored mode, read once; each round's commands (selectedChecks); and, in shadow mode, the
 * failing test files of the whole test command that the round's narrowed selection left out (misses).
 */
export class PrePushSelection {
  private last: TestSelection | null = null;
  private ran = false;
  private readonly missed = new Set<string>();

  private constructor(
    readonly mode: SelectionMode, private readonly repo: Pick<FactoryConfig["repo"], "test_command" | "test_selection">, private readonly log: (line: string) => void,
  ) {}

  /** The stored mode is read only when `repo.test_selection` is set. */
  static async open(
    store: Pick<FactoryStore, "getLearnedSetting">, repo: Pick<FactoryConfig["repo"], "test_command" | "test_selection">, project: string, log: (line: string) => void,
  ): Promise<PrePushSelection> {
    return new PrePushSelection(repo.test_selection ? await selectionMode(store, project) : "shadow", repo, log);
  }

  async commands(commands: readonly GateEntry[], git: TrustedGit, baseSha: string): Promise<GateEntry[]> {
    const s = await selectedChecks(this.repo, commands, git, baseSha, this.log, this.mode);
    this.last = s.selection ?? this.last;
    return s.commands;
  }

  /** A round's result, noted: whether the test command ran, and in shadow mode its failing files outside the selection. */
  saw<R extends CheckRound>(round: R): R {
    const test = round.results.find((r) => isTestCommand(this.repo.test_command, ranEntry(r), true));
    if (!this.last || !test) return round;
    this.ran = true;
    if (this.mode === "shadow" && !test.ok && !this.last.full) for (const f of uncovered(this.last.files, failingTestFiles(test.tail))) this.missed.add(f);
    return round;
  }

  get misses(): string[] {
    return [...this.missed];
  }

  /** What the run records: the last selection, its mode and, after a miss, the missed files and the diff's files. Null: none made. */
  record(): SelectionRecord | null {
    const s = this.last;
    if (!s) return null;
    const miss = this.missed.size > 0 ? { misses: this.misses, changed: s.full ? [] : s.changed } : {};
    return { mode: this.mode, full: s.full, files: s.full ? [] : s.files, reason: s.reason, ...miss };
  }

  /**
   * Counts the run toward the mode switch (noteSelection): a miss, or a clean run; nothing in enforce mode or when the
   * test command never ran. A failed note is logged, never the run's failure.
   */
  async note(d: { store: Parameters<typeof noteSelection>[0]["store"]; clock: { now(): Date } }, project: string, run_id: RunId): Promise<void> {
    if (this.mode !== "shadow" || !this.ran) return;
    try {
      const to = await noteSelection(d, project, this.missed.size > 0 ? "miss" : "clean", run_id);
      if (this.missed.size > 0) this.log(`test selection miss: ${this.misses.join(" ")} (changed: ${this.record()?.changed?.join(" ") ?? ""})`);
      if (to) this.log(`test selection mode for ${project} is now ${to}`);
    } catch (err) {
      this.log(`test selection: the run could not be counted: ${err instanceof Error ? err.message : "unknown"}`.slice(0, 300));
    }
  }
}

