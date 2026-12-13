// What main's newest runs on the forge say (design 05-alarms, main_checks): pure, over the pushed commits newest first.
// The alarm's detail is not scanned yet (the unit scans it).

import type { MainRun } from "../../../shared/forge.js";

/** How long commits may wait on main with no run finishing before the alarm says so. */
export const STALE_MS = 3 * 3_600_000;
/** Failed checks named in the alarm. */
const NAMES = 3;

const short = (sha: string) => sha.slice(0, 12);

export type MainState =
  /** The newest finished run passed and no commit waits too long. */
  | { kind: "green" }
  /** Nothing to say: no run was read, or none has finished yet. */
  | { kind: "unknown" }
  /** `at`: when what it tells happened; a dismissal after that covers it. `count`: the failing commits in a row. */
  | { kind: "alarm"; detail: string; count: number; at: number };

export function mainState(runs: readonly MainRun[], branch: string, now: number): MainState {
  const finished = runs.filter((r) => r.finished_at !== null);
  const newest = finished[0];
  const red = newest?.state === "failed" ? redRuns(finished) : [];
  const parts: string[] = [];
  let at = 0;
  if (newest && red.length > 0) {
    parts.push(redText(red, runs));
    at = Date.parse(newest.finished_at!);
  }
  // The commits pushed after the newest finished one that have checks; the wait starts at the oldest of them, so the
  // first push after a quiet night does not alarm while its own run is still going.
  const waiting = runs.slice(0, newest ? runs.indexOf(newest) : runs.length).filter((r) => r.state !== "none");
  if (waiting.length > 0) {
    const since = Math.max(Date.parse(waiting.at(-1)!.pushed_at), ...finished.map((r) => Date.parse(r.finished_at!)));
    if (now - since >= STALE_MS) {
      parts.push(`no run has finished on ${branch} for 3 hours while new commits arrive; the newest is commit ${short(waiting[0]!.sha)}`);
      at = Math.max(at, since + STALE_MS, Date.parse(waiting[0]!.pushed_at));
    }
  }
  if (parts.length > 0) return { kind: "alarm", detail: parts.join("; also "), count: Math.max(1, red.length), at };
  return newest ? { kind: "green" } : { kind: "unknown" };
}

/** The failed runs from the newest finished one back to the last that passed. */
function redRuns(finished: readonly MainRun[]): MainRun[] {
  const passed = finished.findIndex((r) => r.state === "passed");
  return finished.slice(0, passed === -1 ? finished.length : passed);
}

function redText(red: readonly MainRun[], runs: readonly MainRun[]): string {
  const { failed } = red[0]!;
  const names = failed.slice(0, NAMES).map((f) => (f.timed_out ? `${f.name} (stopped by its time limit)` : f.name));
  if (failed.length > NAMES) names.push(`${failed.length - NAMES} more`);
  const green = runs.find((r) => r.state === "passed");
  const url = failed.find((f) => f.url !== null)?.url;
  return [
    `${names.join(", ")} failed`,
    `first failing commit: ${short(red.at(-1)!.sha)}${green ? "" : " or earlier"}`,
    `last passing commit: ${green ? short(green.sha) : `none in the last ${runs.length} pushes`}`,
    ...(url ? [`run: ${url}`] : []),
  ].join("; ");
}
