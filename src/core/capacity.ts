// Capacity, queued-run waits, failures and files of the Efficiency read (design 06-efficiency): lane use, why queued
// runs waited, what failures cost and the files most touched, over a period, from rows the store already keeps (run
// attempts, `workers` setting changes, claim decisions, host sleeps, run `not_before`, outcomes' `data.files`, items'
// `pr_files`). Pure: no store, no clock; the caller gives the rows, the period and `now`. A figure whose source rows
// are not kept is NOT_RECORDED, never 0.

import { type WaitCause, type WaitInterval, waitCauses } from "./flow-waits.js";
import type { TimeRange } from "./time-range.js";
import type { SettingChange } from "../interfaces/factory-store.js";
import type { ClaimDecision, HostSleep, Run, RunAttempt, RunId, StateChange, WorkItem, WorkItemId } from "../shared/types.js";

const HOUR_MS = 3_600_000;
/** What a figure says when its source rows are not kept. */
export const NOT_RECORDED = "not recorded";
export type NotRecorded = typeof NOT_RECORDED;
/** The most files each file list gives. */
export const CAPACITY_TOP_FILES = 10;

/** [from, to) in ms. */
interface Span {
  from: number;
  to: number;
}

/** The `workers` value with no override (the file's or the default, capped) and the cap an override is cut to. */
export interface WorkersBase {
  base: number;
  cap: number;
}

/** From `at` on, `workers` lanes; null: not known (no base given and no override). */
export interface WorkerStep {
  at: number;
  workers: number | null;
}

/** The global `workers` value over time from its setting changes (any order); the first step starts at -Infinity. */
export function workerSteps(changes: readonly SettingChange[], base?: WorkersBase): WorkerStep[] {
  const rows = changes.filter((c) => c.key === "workers" && c.project === "").sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq);
  const value = (text: string | null): number | null => {
    if (text === null) return base?.base ?? null;
    let n: unknown;
    try { n = JSON.parse(text); } catch { return null; }
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
    return base ? Math.min(n, base.cap) : n;
  };
  const steps: WorkerStep[] = [{ at: -Infinity, workers: rows.length > 0 ? value(rows[0]!.old_value) : (base?.base ?? null) }];
  for (const r of rows) steps.push({ at: Date.parse(r.at), workers: value(r.new_value) });
  return steps;
}

/** The lane-ms of [from, to): the sum of workers × time; null when the count is not known for part of it. */
function laneMs(steps: readonly WorkerStep[], from: number, to: number): number | null {
  let sum = 0;
  for (const [i, s] of steps.entries()) {
    const a = Math.max(s.at, from);
    const b = Math.min(steps[i + 1]?.at ?? Infinity, to);
    if (b <= a) continue;
    if (s.workers === null) return null;
    sum += s.workers * (b - a);
  }
  return sum;
}

/** A claim's busy time with its run's kind. */
export interface BusySpan extends Span {
  run_id: RunId;
  kind: Run["kind"];
}

/**
 * The time each attempt held a lane: a finished attempt from its start to its finish; a `running` one from its start
 * to `now`, only while its run is running with a lease that has not expired (an attempt left `running` past its lease
 * held nothing). An attempt with no start, or whose run is not in `runs`, is left out.
 */
export function busySpans(attempts: readonly RunAttempt[], runs: ReadonlyMap<RunId, Run>, now: number): BusySpan[] {
  const out: BusySpan[] = [];
  for (const a of attempts) {
    const run = runs.get(a.run_id);
    if (!run || a.started_at === null) continue;
    const from = Date.parse(a.started_at);
    let to: number;
    if (a.finished_at !== null) to = Date.parse(a.finished_at);
    else if (a.status === "running" && run.status === "running" && run.lease !== null && Date.parse(run.lease.expires_at) > now) to = now;
    else continue;
    if (to > from) out.push({ run_id: a.run_id, kind: run.kind, from, to });
  }
  return out;
}

const overlap = (s: Span, from: number, to: number): number => Math.max(0, Math.min(s.to, to) - Math.max(s.from, from));
const hours = (ms: number): number => ms / HOUR_MS;

/** One hour of the period: lane-hours available (null in the figures: not recorded) and busy, and busy ÷ available. */
export interface CapacityHour {
  start: string;
  available: number | NotRecorded;
  busy: number;
  /** Null: no lane available that hour. */
  utilization: number | null | NotRecorded;
}

export interface CapacityFigures {
  /** The sum of `workers` × time over the period (to now). */
  available_lane_hours: number | NotRecorded;
  /** The live attempts' time in the period. */
  busy_lane_hours: number;
  utilization: number | null | NotRecorded;
  /** Hour by hour from the period's start; the last hour is cut at the period's end (or now). */
  hours: CapacityHour[];
  /** Busy lane-hours by run kind. */
  busy_by_kind: Record<string, number>;
  /** Test slots are not stored per run. */
  test_slots: NotRecorded;
}

const ratio = (busy: number, available: number | null): number | null | NotRecorded =>
  available === null ? NOT_RECORDED : available === 0 ? null : busy / available;

/** Lane use over `range` as of `now`. */
export function capacityFigures(steps: readonly WorkerStep[], busy: readonly BusySpan[], range: TimeRange, now: number): CapacityFigures {
  const end = Math.min(range.to, now);
  const hoursOut: CapacityHour[] = [];
  for (let t = range.from; t < end; t += HOUR_MS) {
    const to = Math.min(t + HOUR_MS, end);
    const available = laneMs(steps, t, to);
    const b = busy.reduce((s, x) => s + overlap(x, t, to), 0);
    hoursOut.push({ start: new Date(t).toISOString(), available: available === null ? NOT_RECORDED : hours(available), busy: hours(b), utilization: ratio(b, available) });
  }
  const available = laneMs(steps, range.from, end);
  const busy_by_kind: Record<string, number> = {};
  let total = 0;
  for (const x of busy) {
    const ms = overlap(x, range.from, end);
    if (ms === 0) continue;
    total += ms;
    busy_by_kind[x.kind] = (busy_by_kind[x.kind] ?? 0) + hours(ms);
  }
  return {
    available_lane_hours: available === null ? NOT_RECORDED : hours(available),
    busy_lane_hours: hours(total),
    utilization: ratio(total, available),
    hours: hoursOut,
    busy_by_kind,
    test_slots: NOT_RECORDED,
  };
}

/** The spans of [from, to) in which every lane was busy (busy claims ≥ `workers`); unknown worker counts give none. */
export function fullSpans(steps: readonly WorkerStep[], busy: readonly Span[], from: number, to: number): Span[] {
  const points = new Set<number>([from]);
  for (const s of steps) if (s.at > from && s.at < to) points.add(s.at);
  for (const b of busy) for (const t of [b.from, b.to]) if (t > from && t < to) points.add(t);
  const sorted = [...points].sort((a, b) => a - b);
  const out: Span[] = [];
  for (const [i, a] of sorted.entries()) {
    const b = sorted[i + 1] ?? to;
    const lanes = [...steps].reverse().find((s) => s.at <= a)?.workers ?? null;
    if (lanes === null) continue;
    const count = busy.filter((x) => x.from <= a && a < x.to).length;
    if (count < lanes) continue;
    const last = out[out.length - 1];
    if (last && last.to === a) last.to = b;
    else out.push({ from: a, to: b });
  }
  return out;
}

/** The spans hosts slept: each sleep is the gap that ended at `woke_at`. */
export const sleepSpans = (sleeps: readonly HostSleep[]): Span[] =>
  sleeps.map((s) => ({ from: Date.parse(s.woke_at) - s.gap_ms, to: Date.parse(s.woke_at) }));

/** Why a queued run was not claimed, in the order a moment is given its cause. */
export const RUN_WAIT_CAUSES = ["backoff", "dependency", "item_block", "overlap_hold", "paused", "host_asleep", "lanes_busy", "not_claimed"] as const;
export type RunWaitCause = (typeof RUN_WAIT_CAUSES)[number];

/** The item causes that block its runs: a dependency apart, every other block as `item_block`. */
const ITEM_BLOCKS: readonly WaitCause[] = ["owner", "phase_hold", "phases_open", "ci", "main_red", "other"];

/** What a queued-run wait split reads besides the run. Spans are [from, to) in ms. */
export interface RunWaitContext {
  /** The run's item's state intervals (waitCauses). */
  item: readonly WaitInterval[];
  /** The run's claim decision, if it has one. */
  decision?: ClaimDecision;
  /** The pause history; absent when not read, so `paused` is not recorded. */
  paused?: readonly Span[];
  asleep: readonly Span[];
  full: readonly Span[];
}

/** One queued run's wait in [range.from, min(range.to, now)), in ms, and its split by cause, which adds up to it. */
export interface QueuedRunWait {
  run_id: RunId;
  kind: Run["kind"];
  wait_ms: number;
  causes: Record<RunWaitCause, number>;
}

/**
 * The times `run` sat queued: from its creation to its first claim, from each claim's end to the next claim, and,
 * while still queued, from its last claim's end (or its creation) to `now`. A run cancelled before any claim waited
 * until its last update.
 */
export function queuedSpans(run: Run, attempts: readonly RunAttempt[], now: number): Span[] {
  const claims = attempts
    .filter((a) => a.run_id === run.id && a.started_at !== null)
    .map((a) => ({ from: Date.parse(a.started_at!), to: a.finished_at === null ? null : Date.parse(a.finished_at) }))
    .sort((a, b) => a.from - b.from);
  if (claims.length === 0 && run.started_at !== null) claims.push({ from: Date.parse(run.started_at), to: run.finished_at === null ? null : Date.parse(run.finished_at) });
  const out: Span[] = [];
  let since: number | null = Date.parse(run.created_at);
  for (const c of claims) {
    if (since !== null && c.from > since) out.push({ from: since, to: c.from });
    since = c.to;
  }
  if (since !== null) {
    if (run.status === "queued") out.push({ from: since, to: now });
    else if (claims.length === 0) out.push({ from: since, to: Date.parse(run.finished_at ?? run.updated_at) });
  }
  return out.filter((s) => s.to > s.from);
}

/** Each moment of a queued run's wait gets the first cause in RUN_WAIT_CAUSES order that holds at it. */
export function queuedRunWait(run: Run, attempts: readonly RunAttempt[], ctx: RunWaitContext, range: TimeRange, now: number): QueuedRunWait {
  const end = Math.min(range.to, now);
  const d = ctx.decision;
  const holdFrom = d ? Date.parse(d.held_since ?? d.at) : NaN;
  const hold: Span[] = d && d.decision !== "overlap_allowed" ? [{ from: holdFrom, to: d.decision === "held" ? Infinity : Date.parse(d.at) }] : [];
  const spansOf: Record<RunWaitCause, readonly Span[]> = {
    backoff: run.not_before === null ? [] : [{ from: -Infinity, to: Date.parse(run.not_before) }],
    dependency: ctx.item.filter((i) => i.cause === "dependency"),
    item_block: ctx.item.filter((i) => ITEM_BLOCKS.includes(i.cause)),
    overlap_hold: hold,
    paused: ctx.paused ?? [],
    host_asleep: ctx.asleep,
    lanes_busy: ctx.full,
    not_claimed: [{ from: -Infinity, to: Infinity }],
  };
  const causes = Object.fromEntries(RUN_WAIT_CAUSES.map((c) => [c, 0])) as Record<RunWaitCause, number>;
  let wait_ms = 0;
  for (const q of queuedSpans(run, attempts, now)) {
    const a = Math.max(q.from, range.from);
    const b = Math.min(q.to, end);
    if (b <= a) continue;
    wait_ms += b - a;
    const points = new Set<number>([a]);
    for (const list of Object.values(spansOf)) for (const s of list) for (const t of [s.from, s.to]) if (t > a && t < b) points.add(t);
    const sorted = [...points].sort((x, y) => x - y);
    for (const [i, s] of sorted.entries()) {
      const e = sorted[i + 1] ?? b;
      const cause = RUN_WAIT_CAUSES.find((c) => spansOf[c].some((x) => x.from <= s && s < x.to))!;
      causes[cause] += e - s;
    }
  }
  return { run_id: run.id, kind: run.kind, wait_ms, causes };
}

/** One cause's run-hours: the total and by run kind. */
export interface CauseRunHours {
  hours: number;
  by_kind: Record<string, number>;
}

export interface RunWaitFigures {
  /** The runs that waited in the period. */
  runs: number;
  hours: number;
  by_kind: Record<string, number>;
  /** NOT_RECORDED: the source is not read (`paused`: pause history) or not known (`lanes_busy`: the worker count). */
  causes: Record<RunWaitCause, CauseRunHours | NotRecorded>;
}

/** The waits of `waits` summed by cause and kind; `missing` causes are not recorded. */
export function runWaitFigures(waits: readonly QueuedRunWait[], missing: readonly RunWaitCause[]): RunWaitFigures {
  const counted = waits.filter((w) => w.wait_ms > 0);
  const by_kind: Record<string, number> = {};
  const causes = {} as Record<RunWaitCause, CauseRunHours | NotRecorded>;
  for (const c of RUN_WAIT_CAUSES) causes[c] = missing.includes(c) ? NOT_RECORDED : { hours: 0, by_kind: {} };
  for (const w of counted) {
    by_kind[w.kind] = (by_kind[w.kind] ?? 0) + hours(w.wait_ms);
    for (const c of RUN_WAIT_CAUSES) {
      const slot = causes[c];
      if (slot === NOT_RECORDED || w.causes[c] === 0) continue;
      slot.hours += hours(w.causes[c]);
      slot.by_kind[w.kind] = (slot.by_kind[w.kind] ?? 0) + hours(w.causes[c]);
    }
  }
  return { runs: counted.length, hours: hours(counted.reduce((s, w) => s + w.wait_ms, 0)), by_kind, causes };
}

/** A merged item as the failure figures read it. */
export interface MergedForFailures {
  work_item_id: WorkItemId;
  /** Its owner asks (needs_human entries). */
  asks: number;
  /** Its tokens; null: a run without stored usage. */
  tokens: number | null;
}

export interface FailureGroupFigures {
  error_code: string;
  failure_class: string | null;
  count: number;
  worker_hours: number;
}

export interface FailureFigures {
  /** Failed and reaped attempts that ended in the period, by error code and failure class, most first. */
  by_code: FailureGroupFigures[];
  merged: number;
  /** Null: no merged item. */
  asks_per_merged: number | null;
  retries_per_merged: number | null;
  /** Tokens per merged item; null: no merged item with known tokens. */
  tokens_per_merged: { p50: number | null; p90: number | null };
}

const FAILED: readonly RunAttempt["status"][] = ["failed", "lease_expired"];

/** The middle value (the mean of the two middle ones) and the nearest-rank 90th percentile; null for none. */
function percentiles(xs: readonly number[]): { p50: number | null; p90: number | null } {
  if (xs.length === 0) return { p50: null, p90: null };
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return { p50: s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2, p90: s[Math.ceil(0.9 * s.length) - 1]! };
}

/**
 * Failures over `range`: every attempt that failed or was reaped with its end in the period, and, of the `merged`
 * items, the asks, the retries (a claim that follows a failed or reaped claim of the same run; `attempts` of every
 * item, `runs` maps each attempt to its item) and the tokens.
 */
export function failureFigures(attempts: readonly RunAttempt[], runs: ReadonlyMap<RunId, Run>, merged: readonly MergedForFailures[], range: TimeRange): FailureFigures {
  const groups = new Map<string, FailureGroupFigures>();
  for (const a of attempts) {
    if (!FAILED.includes(a.status) || a.finished_at === null) continue;
    const at = Date.parse(a.finished_at);
    if (at < range.from || at >= range.to) continue;
    const code = a.error_code ?? a.status;
    const key = `${code}\u0000${a.failure_class ?? ""}`;
    const g = groups.get(key) ?? { error_code: code, failure_class: a.failure_class, count: 0, worker_hours: 0 };
    g.count++;
    if (a.started_at !== null) g.worker_hours += hours(at - Date.parse(a.started_at));
    groups.set(key, g);
  }
  const ids = new Set(merged.map((m) => m.work_item_id));
  const byRun = new Map<RunId, RunAttempt[]>();
  for (const a of attempts) if (ids.has(runs.get(a.run_id)?.work_item_id as WorkItemId)) byRun.set(a.run_id, [...(byRun.get(a.run_id) ?? []), a]);
  let retries = 0;
  for (const list of byRun.values()) {
    const sorted = [...list].sort((a, b) => a.attempt - b.attempt);
    for (let i = 1; i < sorted.length; i++) if (FAILED.includes(sorted[i - 1]!.status)) retries++;
  }
  const n = merged.length;
  return {
    by_code: [...groups.values()].sort((a, b) => b.count - a.count || b.worker_hours - a.worker_hours || (a.error_code < b.error_code ? -1 : 1)),
    merged: n,
    asks_per_merged: n === 0 ? null : merged.reduce((s, m) => s + m.asks, 0) / n,
    retries_per_merged: n === 0 ? null : retries / n,
    tokens_per_merged: percentiles(merged.flatMap((m) => (m.tokens === null ? [] : [m.tokens]))),
  };
}

export interface FileCount {
  path: string;
  count: number;
}

export interface FileFigures {
  /** Runs finished in the period whose outcome lists `data.files` (the succeeded implement-type runs). */
  by_runs: FileCount[];
  /** Items merged in the period, by their `pr_files`. */
  by_merged: FileCount[];
  /** Claim decisions of the period that held a run on shared files. */
  in_holds: FileCount[];
  /** The files of every other outcome (failed runs, other kinds) are not stored. */
  other_outcomes: NotRecorded;
}

function top(lists: readonly (readonly string[])[], n: number): FileCount[] {
  const counts = new Map<string, number>();
  for (const list of lists) for (const p of new Set(list)) counts.set(p, (counts.get(p) ?? 0) + 1);
  return [...counts].map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1)).slice(0, n);
}

/** The files of a run's outcome: a succeeded outcome's `data.files` when it is a list of paths; else none. */
function outcomeFiles(r: Run): string[] | null {
  const f = r.outcome?.status === "succeeded" ? r.outcome.data.files : undefined;
  return Array.isArray(f) && f.every((x) => typeof x === "string") ? (f as string[]) : null;
}

/** The most touched files over `range`. */
export function fileFigures(runs: readonly Run[], merged: readonly Pick<WorkItem, "pr_files">[], decisions: readonly ClaimDecision[], range: TimeRange, n: number = CAPACITY_TOP_FILES): FileFigures {
  const inRange = (at: string | null) => at !== null && Date.parse(at) >= range.from && Date.parse(at) < range.to;
  return {
    by_runs: top(runs.filter((r) => inRange(r.finished_at)).flatMap((r) => { const f = outcomeFiles(r); return f ? [f] : []; }), n),
    by_merged: top(merged.flatMap((i) => (i.pr_files ? [i.pr_files] : [])), n),
    in_holds: top(decisions.filter((d) => d.decision !== "overlap_allowed" && inRange(d.at)).map((d) => d.shared.map((s) => s.path)), n),
    other_outcomes: NOT_RECORDED,
  };
}

/** An item with its runs and state changes, as the wait split reads it. */
export interface CapacityItem {
  item: Pick<WorkItem, "id">;
  runs: readonly Run[];
  changes: readonly StateChange[];
}

/** What capacityBlocks reads: rows, as the store gives them. */
export interface CapacityInput {
  /** The items open at some time in the period, with their runs and state changes. */
  items: readonly CapacityItem[];
  /** Every attempt of those items' runs. */
  attempts: readonly RunAttempt[];
  settings: readonly SettingChange[];
  sleeps: readonly HostSleep[];
  decisions: readonly ClaimDecision[];
  /** The items merged in the period. */
  merged: readonly (MergedForFailures & Pick<WorkItem, "pr_files">)[];
  /** Absent: the `workers` value with no override is not known. */
  workers?: WorkersBase;
}

export interface CapacityBlocks {
  capacity: CapacityFigures;
  run_waits: RunWaitFigures;
  failures: FailureFigures;
  files: FileFigures;
}

/** Every block over `range` as of `now`. Pause history is not read, so `paused` is not recorded. */
export function capacityBlocks(input: CapacityInput, range: TimeRange, now: number): CapacityBlocks {
  const end = Math.min(range.to, now);
  const runs = input.items.flatMap((i) => i.runs);
  const byId = new Map(runs.map((r) => [r.id, r]));
  const steps = workerSteps(input.settings, input.workers);
  const busy = busySpans(input.attempts, byId, now);
  const capacity = capacityFigures(steps, busy, range, now);
  const ctx = { asleep: sleepSpans(input.sleeps), full: fullSpans(steps, busy, range.from, end) };
  const decisions = new Map(input.decisions.map((d) => [d.run_id, d]));
  const attemptsOf = new Map<RunId, RunAttempt[]>();
  for (const a of input.attempts) attemptsOf.set(a.run_id, [...(attemptsOf.get(a.run_id) ?? []), a]);
  const waits = input.items.flatMap((it) => {
    const item = waitCauses(it.changes, it.runs, range.from, end);
    return it.runs
      .filter((r) => r.kind !== "interactive")
      .map((r) => queuedRunWait(r, attemptsOf.get(r.id) ?? [], { ...ctx, item, ...(decisions.has(r.id) ? { decision: decisions.get(r.id)! } : {}) }, range, now));
  });
  const missing: RunWaitCause[] = capacity.available_lane_hours === NOT_RECORDED ? ["paused", "lanes_busy"] : ["paused"];
  return {
    capacity,
    run_waits: runWaitFigures(waits, missing),
    failures: failureFigures(input.attempts, byId, input.merged, range),
    files: fileFigures(runs, input.merged, input.decisions, range),
  };
}
