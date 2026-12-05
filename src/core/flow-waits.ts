// Where an item's time went (design 06-efficiency): its stored state changes cut into intervals, each from one change
// to the next (the last to `to`), each with one cause read from the item's state during it. Every interval has exactly
// one cause, so an item's hours by cause add up to its time. Pure: no store, clock or model.
//
// Causes: `blocked_on` human is the owner, named by the reason code (the text of `blocked_reason` before its first
// colon; rows from before the ask detail are named the same way, never backfilled); `blocked_reason` phase_hold is a
// phase hold and phases_open a split parent waiting on its open phases; `blocked_on` dependency a dependency; `ci` with
// a reason starting "main is red" main is red, other `ci` CI or checks; budget, outbound and other upstream waits are
// other. Unblocked: READY is queued, RUNNING and REVIEW running, NEW running while a run of the item is in progress
// and queued otherwise. A CLOSED item has no cause.

import { reasonCode } from "../shared/owner-asks.js";
import { PHASES_OPEN, PHASE_HOLD } from "../shared/split-rule.js";
import type { BlockedOn, Run, Stage, StateChange } from "../shared/types.js";

const HOUR_MS = 3_600_000;

/** Every cause, in the order the read lists them. */
export const WAIT_CAUSES = ["owner", "dependency", "phase_hold", "phases_open", "ci", "main_red", "queued", "running", "other"] as const;
export type WaitCause = (typeof WAIT_CAUSES)[number];

/**
 * The causes whose time is another item's too: a split parent's open phases are counted on the phases themselves, so
 * the parent's `phases_open` time is shown on its own and left out of the shares.
 */
export const COUNTED_ELSEWHERE: readonly WaitCause[] = ["phases_open"];

/** One interval of an item's time, [from, to) in ms, with its stage and cause; `reason` is the owner's ask reason. */
export interface WaitInterval {
  from: number;
  to: number;
  stage: Stage;
  cause: WaitCause;
  /** The ask reason code when the cause is the owner; else null. */
  reason: string | null;
}

interface State {
  stage: Stage;
  blocked_on: BlockedOn;
  blocked_reason: string | null;
}

/** The cause of a state (CLOSED has none). */
export function causeOf(s: State): WaitCause {
  if (s.blocked_reason === PHASE_HOLD) return "phase_hold";
  if (s.blocked_reason === PHASES_OPEN) return "phases_open";
  switch (s.blocked_on) {
    case "human": return "owner";
    case "dependency": return "dependency";
    case "ci": return (s.blocked_reason ?? "").startsWith("main is red") ? "main_red" : "ci";
    case "none": return s.stage === "RUNNING" || s.stage === "REVIEW" ? "running" : "queued";
    default: return "other";
  }
}

/** The state before the first change: each field's `from` in the first change that sets it, else NEW, none, null. */
function initial(changes: readonly StateChange[]): State {
  const first = <K extends keyof State>(k: K, fallback: State[K]): State[K] => {
    const c = changes.find((x) => x.changes[k] !== undefined)?.changes[k];
    return (c?.from ?? fallback) as State[K];
  };
  return { stage: first("stage", "NEW"), blocked_on: first("blocked_on", "none"), blocked_reason: first("blocked_reason", null) };
}

/** The state after `c`. */
function apply(s: State, c: StateChange): State {
  const v = <K extends keyof State>(k: K): State[K] => (c.changes[k] !== undefined ? (c.changes[k]!.to as State[K]) : s[k]);
  return { stage: v("stage"), blocked_on: v("blocked_on"), blocked_reason: v("blocked_reason") };
}

/** [from, to) cut at the starts and ends of the runs in progress within it: running inside a run, else `outside`. */
function byRuns(from: number, to: number, runs: readonly Run[], outside: WaitCause): Array<[number, number, WaitCause]> {
  const spans = runs
    .filter((r) => r.started_at !== null)
    .map((r) => [Date.parse(r.started_at!), r.finished_at === null ? to : Date.parse(r.finished_at)] as const)
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const)
    .filter(([a, b]) => a < b)
    .sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number, WaitCause]> = [];
  let at = from;
  for (const [a, b] of spans) {
    if (b <= at) continue;
    if (a > at) out.push([at, a, outside]);
    out.push([Math.max(a, at), b, "running"]);
    at = b;
  }
  if (at < to) out.push([at, to, outside]);
  return out;
}

/**
 * An item's intervals within [from, to) (ms): from its state changes (any order; read by version) and its runs. Time
 * before the first change has the state that change started from; CLOSED time is left out.
 */
export function waitCauses(changes: readonly StateChange[], runs: readonly Run[], from: number, to: number): WaitInterval[] {
  const sorted = [...changes].sort((a, b) => a.version - b.version);
  const out: WaitInterval[] = [];
  let state = initial(sorted);
  let start = from;
  const emit = (end: number) => {
    const a = Math.max(start, from);
    const b = Math.min(end, to);
    if (a >= b || state.stage === "CLOSED") return;
    const cause = causeOf(state);
    const reason = cause === "owner" ? reasonCode(state.blocked_reason) : null;
    const parts: Array<[number, number, WaitCause]> = state.stage === "NEW" && cause === "queued" ? byRuns(a, b, runs, "queued") : [[a, b, cause]];
    for (const [x, y, c] of parts) out.push({ from: x, to: y, stage: state.stage, cause: c, reason: c === "owner" ? reason : null });
  };
  for (const c of sorted) {
    const at = Date.parse(c.at);
    emit(at);
    start = Math.max(start, at);
    state = apply(state, c);
  }
  emit(to);
  return out;
}

/** One cause's hours and share. `counted` false: the time is another item's too, so it has no share. */
export interface CauseHours {
  hours: number;
  /** hours ÷ the hours of the counted causes; null when not counted. */
  share: number | null;
  counted: boolean;
}

/** Hours by cause over many intervals. A cause with no interval is null: no data, never 0. */
export interface WaitSplit {
  /** The hours of the counted causes (every cause but those counted elsewhere). */
  hours: number;
  causes: Record<WaitCause, CauseHours | null>;
  /** The owner's hours by ask reason. */
  owner_reasons: Record<string, number>;
}

/** The hours and shares of `intervals` by cause. */
export function waitSplit(intervals: readonly WaitInterval[]): WaitSplit {
  const ms = new Map<WaitCause, number>();
  const reasons: Record<string, number> = {};
  for (const i of intervals) {
    const d = i.to - i.from;
    ms.set(i.cause, (ms.get(i.cause) ?? 0) + d);
    if (i.reason !== null) reasons[i.reason] = (reasons[i.reason] ?? 0) + d / HOUR_MS;
  }
  const countedMs = [...ms].filter(([c]) => !COUNTED_ELSEWHERE.includes(c)).reduce((s, [, v]) => s + v, 0);
  const causes = Object.fromEntries(WAIT_CAUSES.map((c) => {
    const v = ms.get(c);
    if (v === undefined) return [c, null];
    const counted = !COUNTED_ELSEWHERE.includes(c);
    return [c, { hours: v / HOUR_MS, share: counted && countedMs > 0 ? v / countedMs : null, counted }];
  })) as Record<WaitCause, CauseHours | null>;
  return { hours: countedMs / HOUR_MS, causes, owner_reasons: reasons };
}
