// What the gate checks share with the agent runner contract and the controller: gate entries, check rounds, the test selection shapes (src/core/checks.ts, src/core/test-selection.ts), and redaction.

import type { StateChangeDetail } from "./types.js";

/**
 * A gate command entry as factory.config.json writes it (design 04-gate-commands): a plain argv, run in the run
 * folder, or `{ "dir": <folder>, "argv": [...] }`, run in that folder inside the run folder. Never a shell string.
 */
export type GateEntry = readonly string[] | { readonly dir: string; readonly argv: readonly string[] };

export interface CheckResult {
  /** The argv that ran. */
  command: string[];
  /** Its entry's folder inside the run folder (a `{ dir, argv }` entry); absent: the run folder. */
  dir?: string;
  ok: boolean;
  /** "passed", "exited 1", "timed out", "could not run: ...". */
  how: string;
  /** The last CHECK_TAIL_CHARS of stdout and stderr, redacted. Empty for a passing check. */
  tail: string;
  /** The done-when lines this command checks (doneCheckRound); absent: none. */
  lines?: string[];
  /** A test file check whose file does not exist (doneCheckRound's `missing`): the file, and the closest existing one by name. */
  missing?: { file: string; closest: string | null };
}

export interface CheckRound {
  /** The commands that ran, in order; the last one is the failure, if any. */
  results: CheckResult[];
  failed: CheckResult | null;
}

/** `repo.test_selection`: hand-written hub files (neither picked nor walked) and the always-run files or prefixes. */
export interface TestSelectionConfig { hubs: string[]; always: string[] }

/** Whether the check before push narrows the test command (enforce) or runs it whole and records the selection (shadow). */
export type SelectionMode = "shadow" | "enforce";

/** What the text says in place of a redacted value. */
export const REDACTED = "[redacted]";

/** Every occurrence of every value replaced by REDACTED, longest value first. Empty values are skipped. */
export function redact(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of [...values].filter((x) => x !== "").sort((a, b) => b.length - a.length)) out = out.split(v).join(REDACTED);
  return out;
}

/**
 * The done-when lines' results an implement run's outcome carries (`done_checks`: on the succeeded data, or on a failed
 * outcome) as a state change's detail field, JSON text as `failed_checks` is; absent when the outcome has none.
 */
export function doneChecksDetail(fields: object | null | undefined): StateChangeDetail | undefined {
  const done = (fields as { done_checks?: unknown } | null | undefined)?.done_checks;
  return Array.isArray(done) ? { done_checks: JSON.stringify(done) } : undefined;
}
