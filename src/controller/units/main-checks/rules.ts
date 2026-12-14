// What main's newest runs on the forge say (design 05-alarms, main_checks): pure, over the pushed commits newest first.
// The alarm's detail is not scanned yet (the unit scans it). Each red check keeps its own first failing commit and last
// passing commit in the open alarm's detail, so they survive past the 5 pushes read (`keptStarts` parses them back).

import type { MainFailure, MainRun } from "../../../shared/forge.js";

/** How long commits may wait on main with no run finishing before the alarm says so. */
export const STALE_MS = 3 * 3_600_000;
/** Failed checks named in the alarm. */
const NAMES = 3;
/** Pushes the default read reaches; a marker of this many or fewer is a shallow one. */
const SHALLOW_PUSHES = 5;

const short = (sha: string) => sha.slice(0, 12);

export type MainState =
  /** The newest finished run passed and no commit waits too long. */
  | { kind: "green" }
  /** Nothing to say: no run was read, or none has finished yet. */
  | { kind: "unknown" }
  /** `at`: when what it tells happened; a dismissal after that covers it. `count`: the failing commits in a row. */
  | { kind: "alarm"; detail: string; count: number; at: number };

/** A red check's start as the open alarm's detail kept it, both as written: `first` (its " or earlier" included), `last` a sha or "none in the last N pushes". */
export interface KeptStart {
  first: string;
  last: string;
}

const SHA = "[0-9a-f]{12}";
const PART = new RegExp(`^(.+) failed; first failing commit: (${SHA}(?: or earlier)?); last passing commit: (${SHA}|none in the last (\\d+) pushes)(?:; run: .*)?$`);

/** The starts an open alarm's detail names, by check label; parts that do not match (the 3-hour text) are ignored. */
export function keptStarts(detail: string | null | undefined): Map<string, KeptStart> {
  const kept = new Map<string, KeptStart>();
  for (const part of (detail ?? "").split("; also ")) {
    const m = PART.exec(part);
    if (!m) continue;
    for (const name of m[1]!.split(", ")) kept.set(name, { first: m[2]!, last: m[3]! });
  }
  return kept;
}

/** True when a red check's start is still unknown after a shallow read: "or earlier" with "none in the last N pushes", N of 5 or fewer. */
export function startUnknown(state: MainState): boolean {
  if (state.kind !== "alarm") return false;
  return state.detail.split("; also ").some((part) => {
    const m = PART.exec(part);
    return m !== null && m[2]!.endsWith(" or earlier") && m[4] !== undefined && Number(m[4]) <= SHALLOW_PUSHES;
  });
}

export function mainState(runs: readonly MainRun[], branch: string, now: number, kept: ReadonlyMap<string, KeptStart> = new Map()): MainState {
  const finished = runs.filter((r) => r.finished_at !== null);
  const newest = finished[0];
  const red = newest?.state === "failed" ? redRuns(finished) : [];
  const parts: string[] = [];
  let at = 0;
  if (newest && red.length > 0) {
    parts.push(redText(red, runs, kept));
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

const label = (f: MainFailure) => (f.timed_out ? `${f.name} (stopped by its time limit)` : f.name);

/** Checks failing now, grouped by their start: each check names its own first failing commit and last passing commit. */
function redText(red: readonly MainRun[], runs: readonly MainRun[], kept: ReadonlyMap<string, KeptStart>): string {
  const { failed } = red[0]!;
  const green = runs.find((r) => r.state === "passed");
  const labels = failed.slice(0, NAMES).map(label);
  if (failed.length > NAMES) labels.push(`${failed.length - NAMES} more`);
  const groups = new Map<string, string[]>();
  for (const name of labels) {
    const old = kept.get(name);
    const oldest = red.findLast((r) => r.failed.some((f) => label(f) === name)) ?? red.at(-1)!;
    // Kept as written unless this read reaches further: a passing commit, or more pushes than the kept marker names.
    const depth = Number(/none in the last (\d+) pushes/.exec(old?.last ?? "")?.[1] ?? 0);
    const keep = old !== undefined && !green && (depth === 0 || runs.length <= depth);
    const first = old && (keep || !old.first.endsWith(" or earlier")) ? old.first : `${short(oldest.sha)}${green ? "" : " or earlier"}`;
    const last = green ? short(green.sha) : keep ? old!.last : `none in the last ${runs.length} pushes`;
    const key = `first failing commit: ${first}; last passing commit: ${last}`;
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const url = failed.find((f) => f.url !== null)?.url;
  return [[...groups].map(([key, names]) => `${names.join(", ")} failed; ${key}`).join("; also "), ...(url ? [`run: ${url}`] : [])].join("; ");
}
