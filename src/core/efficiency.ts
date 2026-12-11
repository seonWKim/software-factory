// Efficiency (design 06-efficiency): how many items the factory finishes and what each finished item takes, read
// from what the store already holds. Finished: a factory item CLOSED as completed with a stored merge evaluation,
// counted at its merged_at. Tokens are the same stored run usage as Spend (runTokenCount); a run with no stored usage
// is found from its outcome, never from runTokenCount's 0, and leaves its item out of the token figures, counted
// apart. Weeks are ISO weeks (Monday 00:00 UTC). Every figure covers a chosen period (a TimeRange, 7 days by default):
// the per-item figures compare it with the period of the same length just before it, the charts end at its end. The
// flow figures add lead time, time per stage and the waiting time by cause (src/core/flow-waits.ts). Pure, apart from
// readEfficiency's store reads; no table of its own. The capacity, queued-run wait, failure and file blocks are
// src/core/capacity.ts.

import type { MergeEvaluation } from "../shared/stores/merge-evaluation.js";
import { CAPACITY_TOP_FILES, type CapacityBlocks, type FileCount, type FileFigures, type WorkersBase, capacityBlocks } from "./capacity.js";
import { DEFAULT_HOTSPOT_THRESHOLD } from "./hotspots.js";
import { type WaitInterval, type WaitSplit, waitCauses, waitSplit } from "./flow-waits.js";
import { ownerAsks } from "./owner-asks.js";
import { SPEND_KINDS, dayStart, weekStart } from "./spend.js"; import { DAY_MS } from "../shared/time.js";
import { type TimeRange, previousRange } from "./time-range.js";
import { type Run, type Stage, type StateChange, type Timestamp, type WorkItem, type WorkItemId, outcomeCost, runTokenCount } from "../shared/types.js";
import type { FactoryStore } from "../interfaces/factory-store.js";

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * DAY_MS;
/** Bars of each chart: hours of the last day, days of the last two weeks, ISO weeks (the current one included). */
const EFFICIENCY_HOURS = 24;
const EFFICIENCY_DAYS = 14;
const EFFICIENCY_WEEKS = 8;
/** The most slowest and costliest items a period lists. */
const EFFICIENCY_TOP = 5;
/** The most closed items one read looks at (the finished items and the left-out count): a longest range and the one before it. */
const EFFICIENCY_CLOSED_CAP = 50_000;
/** The most `workers` setting changes and host sleeps one read looks at, newest first. */
const EFFICIENCY_ROWS_CAP = 5_000;
/** The period the figures cover when the query names none. */
export const EFFICIENCY_DEFAULT_RANGE = "7d";

/** The store reads efficiency needs: one read each, never one per item. */
export type EfficiencyStore = Pick<
  FactoryStore,
  "listMergeEvaluations" | "listWorkItemsWhere" | "listRunsOfItems" | "listStateChangesOfItems" | "listRunAttempts" | "listSettingChanges" | "listHostSleeps" | "listClaimDecisionsSince"
>;

/** A finished item: its merge time and every run it had; its state changes and whether its merge was reverted or fixed forward. */
export interface FinishedItem {
  item: WorkItem;
  merged_at: Timestamp;
  runs: readonly Run[];
  /** Absent: none read (no asks). */
  changes?: readonly StateChange[];
  /** Absent: false. */
  reverted_or_fixed?: boolean;
}

/** An item with its runs and state changes, as the wait split reads it. */
export interface TrackedItem {
  item: WorkItem;
  runs: readonly Run[];
  changes: readonly StateChange[];
}

/** A median (p50) and nearest-rank 90th percentile; null: no data. */
interface Percentiles {
  p50: number | null;
  p90: number | null;
}

/** The stages an item spends time in before it closes. */
const FLOW_STAGES = ["NEW", "READY", "RUNNING", "REVIEW"] as const satisfies readonly Stage[];

/**
 * Where the period's time went. Lead time (created to merged) and time per stage are in ms, over the items finished in
 * the period. The waits are hours and shares by cause: over the finished items' whole lives, and over every item open
 * in the period, clipped to it. A cause with no interval is null: no data, never 0.
 */
interface FlowFigures {
  lead: Percentiles;
  /** An item's time in a stage; only the items that spent time in it count. */
  cycle: Record<(typeof FLOW_STAGES)[number], Percentiles>;
  waits: { finished: WaitSplit; open: WaitSplit };
}

/** A merged item as the owner figures read it: its state changes and whether its merge was reverted or fixed forward. */
interface MergedForOwner {
  changes: readonly StateChange[];
  reverted_or_fixed: boolean;
}

/**
 * What merged items took from the owner (design 06-efficiency). Null is no data, never 0: touches and the wait need
 * an ask on the merged items (asks are recorded from 2026-11-22, not backfilled), the rate needs a merge.
 */
export interface OwnerFigures {
  merged: number;
  /** Asks (entries into an owner state) on the merged items. */
  asks: number;
  /** asks ÷ merged. */
  touches_per_merged: number | null;
  /** The median wait of the answered asks, in hours. */
  wait_hours_median: number | null;
  /** Merges reverted or fixed forward ÷ merged. */
  revert_rate: number | null;
  reverted_or_fixed: number;
}

/** The owner figures of `merged` items. */
export function ownerFigures(merged: readonly MergedForOwner[]): OwnerFigures {
  const asks = ownerAsks(merged.flatMap((m) => m.changes));
  const waits = asks.flatMap((a) => (a.wait_ms === null ? [] : [a.wait_ms / HOUR_MS]));
  const bad = merged.filter((m) => m.reverted_or_fixed).length;
  return {
    merged: merged.length,
    asks: asks.length,
    touches_per_merged: asks.length === 0 ? null : asks.length / merged.length,
    wait_hours_median: median(waits),
    revert_rate: merged.length === 0 ? null : bad / merged.length,
    reverted_or_fixed: bad,
  };
}

/** One finished item's figures. Null: not known (a run without usage, or without a start or finish time). */
export interface ItemFigures {
  work_item_id: WorkItemId;
  title: string | null;
  merged_at: Timestamp;
  /** merged_at minus created_at. */
  total_ms: number;
  /** The sum of its runs' finished_at minus started_at. */
  agent_ms: number | null;
  /** total_ms minus agent_ms. */
  waiting_ms: number | null;
  tokens: number | null;
  /** The sum of the runs' known costs; null when no run has one. */
  cost_usd: number | null;
  /** Its runs with no stored usage. */
  runs_without_usage: number;
}

/** A period's figure: median and 90th percentile (null: no data), their change from the period before, items not counted. */
interface Figure {
  median: number | null;
  p90: number | null;
  median_change: number | null;
  p90_change: number | null;
  not_counted: number;
}

interface Bar {
  /** Start of the hour, day or week (ISO time). */
  start: string;
  count: number;
}

export interface Chart {
  bars: Bar[];
  total: number;
}

/** One step of a period's trend: the medians of the items finished in [start, start + step). Null: no data. */
interface TrendPoint {
  start: string;
  finished: number;
  tokens: number | null;
  total: number | null;
  agent: number | null;
  waiting: number | null;
}

/** A period's medians step by step: by hour up to 2 days, by day up to 60 days, else by week; steps start at the period's start. */
export interface Trend {
  step: "hour" | "day" | "week";
  points: TrendPoint[];
}

/** The figures of the items finished in a period; each change is from the period of the same length just before it. */
export interface EfficiencyPeriod {
  finished: number;
  finished_change: number | null;
  tokens: Figure;
  total: Figure;
  agent: Figure;
  waiting: Figure;
  /** What the period's finished items took from the owner. */
  owner: OwnerFigures;
  /** Absent on the period before, which only gives the changes. */
  trend?: Trend;
  /** By total time, longest first. */
  slowest: ItemFigures[];
  /** By known USD cost, highest first; items with no known cost are not listed. */
  costliest: ItemFigures[];
}

export interface Efficiency {
  hours: Chart;
  days: Chart;
  weeks: Chart;
  /** The period the figures cover, [from, to), and the start of the one before it (ISO times). */
  range: { from: string; to: string; previous_from: string };
  period: EfficiencyPeriod;
  flow: FlowFigures;
  /** CLOSED factory items of the period that did not finish: cancelled (won't do, duplicate), rejected, failed. */
  left_out: { total: number; cancelled: number; rejected: number; failed: number };
  /** Runs of the period's finished items with no stored usage. */
  runs_without_usage: number;
}

/**
 * Whether a run has stored usage: from its outcome, never from runTokenCount's 0. Null outcome: none. Succeeded: a
 * `data.tokens` or `data.usage` figure. Failed: its `usage`.
 */
export function runHasUsage(r: Pick<Run, "outcome">): boolean {
  const o = r.outcome;
  if (!o) return false;
  if (o.status === "succeeded") return typeof o.data.tokens === "number" || (typeof o.data.usage === "object" && o.data.usage !== null);
  return o.usage !== undefined && o.usage !== null;
}

/** The middle value; the mean of the two middle values for an even count. Null for none. */
export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** The nearest-rank 90th percentile: sorted[ceil(0.9 × n) − 1]. Null for none. */
export function p90(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.ceil(0.9 * s.length) - 1]!;
}

/** The change from `prev` to `cur` as a whole percent; null when either is missing or `prev` is 0. */
export function change(cur: number | null, prev: number | null): number | null {
  if (cur === null || prev === null || prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

/** The runs that count: the agent kinds Spend counts, once claimed or finished (a run never claimed did nothing). */
const counted = (r: Run): boolean => SPEND_KINDS.includes(r.kind) && (r.started_at !== null || r.finished_at !== null || r.outcome !== null);

/** One finished item's figures from its runs (retries, reviews and resolves included). */
export function itemFigures(f: FinishedItem): ItemFigures {
  const runs = f.runs.filter(counted);
  const total_ms = Date.parse(f.merged_at) - Date.parse(f.item.created_at);
  const withoutUsage = runs.filter((r) => !runHasUsage(r)).length;
  const timed = runs.every((r) => r.started_at !== null && r.finished_at !== null);
  const agent_ms = timed ? runs.reduce((s, r) => s + (Date.parse(r.finished_at!) - Date.parse(r.started_at!)), 0) : null;
  const costs = runs.map((r) => outcomeCost(r.outcome)).filter((c): c is number => c !== null);
  return {
    work_item_id: f.item.id,
    title: f.item.title,
    merged_at: f.merged_at,
    total_ms,
    agent_ms,
    waiting_ms: agent_ms === null ? null : total_ms - agent_ms,
    tokens: withoutUsage > 0 ? null : runs.reduce((s, r) => s + runTokenCount(r), 0),
    cost_usd: costs.length === 0 ? null : costs.reduce((s, c) => s + c, 0),
    runs_without_usage: withoutUsage,
  };
}

/** Median and 90th percentile of the known values; the unknown ones counted apart. Changes are set by the caller. */
function figure(values: readonly (number | null)[]): Figure {
  const known = values.filter((v): v is number => v !== null);
  return { median: median(known), p90: p90(known), median_change: null, p90_change: null, not_counted: values.length - known.length };
}

const withChange = (cur: Figure, prev: Figure): Figure => ({ ...cur, median_change: change(cur.median, prev.median), p90_change: change(cur.p90, prev.p90) });

const byId = (a: ItemFigures, b: ItemFigures): number => (a.work_item_id < b.work_item_id ? -1 : 1);

/** A chart of `n` bars of `size` ms ending with the one holding `last`, counting each time in `at`. */
function chart(at: readonly number[], last: number, size: number, n: number): Chart {
  const first = last - (n - 1) * size;
  const bars = Array.from({ length: n }, (_, i) => ({ start: new Date(first + i * size).toISOString(), count: 0 }));
  for (const t of at) {
    const i = Math.floor((t - first) / size);
    if (i >= 0 && i < n) bars[i]!.count++;
  }
  return { bars, total: bars.reduce((s, b) => s + b.count, 0) };
}

/** The figures of the finished items merged in [r.from, r.to); changes are set by the caller. */
function periodFigures(figures: readonly ItemFigures[], merged: readonly FinishedItem[], r: TimeRange): EfficiencyPeriod {
  const within = (f: { merged_at: Timestamp }) => Date.parse(f.merged_at) >= r.from && Date.parse(f.merged_at) < r.to;
  const items = figures.filter(within);
  const timed = items.filter((f) => f.agent_ms !== null);
  const untimed = items.length - timed.length;
  const time = (pick: (f: ItemFigures) => number | null): Figure => ({ ...figure(timed.map(pick)), not_counted: untimed });
  return {
    finished: items.length,
    finished_change: null,
    tokens: figure(items.map((f) => f.tokens)),
    total: time((f) => f.total_ms),
    agent: time((f) => f.agent_ms),
    waiting: time((f) => f.waiting_ms),
    owner: ownerFigures(merged.filter(within).map((f) => ({ changes: f.changes ?? [], reverted_or_fixed: f.reverted_or_fixed ?? false }))),
    slowest: [...items].sort((a, b) => b.total_ms - a.total_ms || byId(a, b)).slice(0, EFFICIENCY_TOP),
    costliest: items.filter((f) => f.cost_usd !== null).sort((a, b) => b.cost_usd! - a.cost_usd! || byId(a, b)).slice(0, EFFICIENCY_TOP),
  };
}

/** The trend of `figures` over `r`: the step by the period's length, the last step cut at r.to. */
export function trend(figures: readonly ItemFigures[], r: TimeRange): Trend {
  const len = r.to - r.from;
  const step = len <= 2 * DAY_MS ? "hour" : len <= 60 * DAY_MS ? "day" : "week";
  const size = { hour: HOUR_MS, day: DAY_MS, week: WEEK_MS }[step];
  const points: TrendPoint[] = [];
  for (let start = r.from; start < r.to; start += size) {
    const end = Math.min(start + size, r.to);
    const items = figures.filter((f) => Date.parse(f.merged_at) >= start && Date.parse(f.merged_at) < end);
    const med = (pick: (f: ItemFigures) => number | null) => median(items.map(pick).filter((v): v is number => v !== null));
    points.push({ start: new Date(start).toISOString(), finished: items.length, tokens: med((f) => f.tokens), total: med((f) => f.agent_ms === null ? null : f.total_ms), agent: med((f) => f.agent_ms), waiting: med((f) => f.waiting_ms) });
  }
  return { step, points };
}

const percentiles = (xs: readonly number[]): Percentiles => ({ p50: median(xs), p90: p90(xs) });

/** The flow figures of the items finished in `range` and of the `open` items (any open in it), as of `now` (ms). */
export function flowFigures(finished: readonly FinishedItem[], open: readonly TrackedItem[], range: TimeRange, now: number): FlowFigures {
  const done = finished.filter((f) => Date.parse(f.merged_at) >= range.from && Date.parse(f.merged_at) < range.to);
  const lives = done.map((f) => waitCauses(f.changes ?? [], f.runs, Date.parse(f.item.created_at), Date.parse(f.merged_at)));
  const inStage = (s: Stage) => lives.map((xs) => xs.filter((x) => x.stage === s).reduce((t, x) => t + x.to - x.from, 0)).filter((ms) => ms > 0);
  const end = Math.min(range.to, now);
  const openXs: WaitInterval[] = open.flatMap((t) => waitCauses(t.changes, t.runs, Math.max(range.from, Date.parse(t.item.created_at)), end));
  return {
    lead: percentiles(done.map((f) => Date.parse(f.merged_at) - Date.parse(f.item.created_at))),
    cycle: Object.fromEntries(FLOW_STAGES.map((s) => [s, percentiles(inStage(s))])) as FlowFigures["cycle"],
    waits: { finished: waitSplit(lives.flat()), open: waitSplit(openXs) },
  };
}

/**
 * The figures of `finished` items over `range`, the `closed` ones left out and the `open` ones' waits, as of `now`
 * (ms). The charts end at the period's end.
 */
export function summarizeEfficiency(finished: readonly FinishedItem[], closed: readonly WorkItem[], now: number, range: TimeRange, open: readonly TrackedItem[] = []): Efficiency {
  const end = Math.min(range.to, now);
  const thisWeek = weekStart(end);
  const mergedAt = finished.map((f) => Date.parse(f.merged_at)).filter((t) => t <= now);
  const merged = finished.filter((f) => Date.parse(f.merged_at) <= now);
  const figures = merged.map(itemFigures);

  const before = previousRange(range);
  const prev = periodFigures(figures, merged, before);
  const period = periodFigures(figures, merged, range);
  period.finished_change = change(period.finished, prev.finished);
  for (const k of ["tokens", "total", "agent", "waiting"] as const) period[k] = withChange(period[k], prev[k]);
  period.trend = trend(figures, range);
  const inRange = (at: string) => Date.parse(at) >= range.from && Date.parse(at) < range.to;

  const left_out = { total: 0, cancelled: 0, rejected: 0, failed: 0 };
  for (const it of closed) {
    if (it.stage !== "CLOSED" || it.origin !== "factory" || !inRange(it.updated_at)) continue;
    const r = it.close_reason;
    if (r === null || r === "completed") continue;
    left_out.total++;
    // Cancelled: won't do or duplicate.
    left_out[r === "rejected" || r === "failed" ? r : "cancelled"]++;
  }

  return {
    hours: chart(mergedAt, Math.floor(end / HOUR_MS) * HOUR_MS, HOUR_MS, EFFICIENCY_HOURS),
    days: chart(mergedAt, dayStart(end), DAY_MS, EFFICIENCY_DAYS),
    weeks: chart(mergedAt, thisWeek, WEEK_MS, EFFICIENCY_WEEKS),
    range: { from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString(), previous_from: new Date(before.from).toISOString() },
    period,
    flow: flowFigures(merged, open, range, now),
    left_out,
    runs_without_usage: figures.filter((f) => inRange(f.merged_at)).reduce((s, f) => s + f.runs_without_usage, 0),
  };
}

/**
 * Efficiency as of `now` over `range`: one read each of the merge evaluations, the closed items, the open items, and
 * the runs and state changes of the finished items and of every item open in `range`, from the older of the charts'
 * first week and the period before `range`. Adopted items (a person's PR) are left out. The capacity blocks add the
 * run attempts of the items open in `range` (one read per item: the store has no window read of attempts), the newest
 * setting changes and host sleeps, and the claim decisions since that first week; `workers` is the `workers` value
 * with no override, absent when the caller has no settings (lane-hours available are then not recorded).
 */
export async function readEfficiency(store: EfficiencyStore, now: Date, range: TimeRange, workers?: WorkersBase): Promise<Efficiency & CapacityBlocks> {
  const ms = now.getTime();
  const since = Math.min(weekStart(Math.min(range.to, ms)) - (EFFICIENCY_WEEKS - 1) * WEEK_MS, previousRange(range).from);
  const sinceIso = new Date(since).toISOString() as Timestamp;
  // An item merged twice counts once, at its latest merge.
  const latest = new Map<WorkItemId, MergeEvaluation>();
  for (const e of await store.listMergeEvaluations(sinceIso)) {
    const seen = latest.get(e.work_item_id);
    if (!seen || e.merged_at > seen.merged_at) latest.set(e.work_item_id, e);
  }
  // An item closes after its merge, so the closes since `since` hold every finished item.
  const closed = await store.listWorkItemsWhere({ stage: "CLOSED", updated_since: sinceIso, limit: EFFICIENCY_CLOSED_CAP });
  const items = new Map(closed.map((i) => [i.id, i]));
  const done = [...latest.values()].filter((e) => {
    const item = items.get(e.work_item_id);
    return item !== undefined && item.close_reason === "completed" && item.origin === "factory";
  });
  // Every factory item open at some time in `range`: still open, or closed within or after it.
  const notClosed = (await store.listWorkItemsWhere({ exclude_closed: true, exclude_system: true, limit: EFFICIENCY_CLOSED_CAP })).filter((i) => i.stage !== "CLOSED");
  const openInRange = [...notClosed, ...closed.filter((i) => Date.parse(i.updated_at) >= range.from)]
    .filter((i) => i.origin === "factory" && Date.parse(i.created_at) < range.to);
  const ids = [...new Set([...done.map((e) => e.work_item_id), ...openInRange.map((i) => i.id)])];
  const runs = groupBy(await store.listRunsOfItems(ids));
  const changes = groupBy(await store.listStateChangesOfItems(ids));
  const finished: FinishedItem[] = done.map((e) => ({
    item: items.get(e.work_item_id)!,
    merged_at: e.merged_at,
    runs: runs.get(e.work_item_id) ?? [],
    changes: changes.get(e.work_item_id) ?? [],
    reverted_or_fixed: e.reverted > 0 || e.fixed_forward > 0,
  }));
  const open = openInRange.map((item) => ({ item, runs: runs.get(item.id) ?? [], changes: changes.get(item.id) ?? [] }));
  const ran = open.filter((o) => o.runs.some((r) => r.started_at !== null)).map((o) => o.item.id);
  const attempts = (await Promise.all(ran.map((id) => store.listRunAttempts(id)))).flat();
  const merged = finished
    .filter((f) => Date.parse(f.merged_at) >= range.from && Date.parse(f.merged_at) < Math.min(range.to, ms))
    .map((f) => ({ work_item_id: f.item.id, pr_files: f.item.pr_files, asks: ownerAsks(f.changes ?? []).length, tokens: itemFigures(f).tokens }));
  const blocks = capacityBlocks({
    items: open,
    attempts,
    settings: await store.listSettingChanges(EFFICIENCY_ROWS_CAP),
    sleeps: await store.listHostSleeps({ limit: EFFICIENCY_ROWS_CAP }),
    decisions: await store.listClaimDecisionsSince(sinceIso),
    merged,
    ...(workers ? { workers } : {}),
  }, range, ms);
  return { ...summarizeEfficiency(finished, closed, ms, range, open), ...blocks };
}

/** One hotspot file: the runs that touched it, the merged items that did and the holds on it. Null: not known. */
export interface HotspotFile {
  path: string;
  runs: number;
  merged_items: number | null;
  holds: number | null;
}

/**
 * The files with at least `threshold` runs over the period (`conflict_hotspot_threshold`, the report's hotspot
 * rule), most runs first. A count is read from its top list: a path missing from a list that is not full has 0; from
 * a full list it is below its last entry, so it is not known (null, never 0).
 */
export function hotspotFiles(files: Pick<FileFigures, "by_runs" | "by_merged" | "in_holds">, threshold: number = DEFAULT_HOTSPOT_THRESHOLD): HotspotFile[] {
  const count = (list: readonly FileCount[], path: string): number | null =>
    list.find((f) => f.path === path)?.count ?? (list.length >= CAPACITY_TOP_FILES ? null : 0);
  return files.by_runs
    .filter((f) => f.count >= threshold)
    .map((f) => ({ path: f.path, runs: f.count, merged_items: count(files.by_merged, f.path), holds: count(files.in_holds, f.path) }));
}

/** Rows by their item, in the order read. */
function groupBy<T extends { work_item_id: WorkItemId }>(rows: readonly T[]): Map<WorkItemId, T[]> {
  const out = new Map<WorkItemId, T[]>();
  for (const r of rows) {
    const list = out.get(r.work_item_id);
    if (list) list.push(r);
    else out.set(r.work_item_id, [r]);
  }
  return out;
}
