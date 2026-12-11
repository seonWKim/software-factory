// Health's Efficiency tab (design 06-efficiency): GET /api/v1/efficiency?range= | ?from=&to=, finished items per hour,
// day and week, the token and time figures per finished item over the chosen period against the period before it, and
// the per-tier merge record. Null figures mean no data, never 0.

import { useApi } from "./client.js";

const EFFICIENCY_API = "/api/v1/efficiency";

interface EfficiencyBar { start: string; count: number }
export interface EfficiencyChart { bars: EfficiencyBar[]; total: number }

/** Median and 90th percentile (null: no data), their change in whole percent (null: none), items not counted. */
export interface EfficiencyFigure {
  median: number | null;
  p90: number | null;
  median_change: number | null;
  p90_change: number | null;
  not_counted: number;
}

export interface EfficiencyItem {
  work_item_id: string;
  title: string | null;
  merged_at: string;
  total_ms: number;
  agent_ms: number | null;
  waiting_ms: number | null;
  tokens: number | null;
  cost_usd: number | null;
  runs_without_usage: number;
}

/** One step of the period's trend: the medians of the items finished in it (null: no data). */
export interface EfficiencyTrendPoint {
  start: string;
  finished: number;
  tokens: number | null;
  total: number | null;
  agent: number | null;
  waiting: number | null;
}

/** What a period's finished items took from the owner. Null: no data. */
export interface EfficiencyOwner {
  merged: number;
  asks: number;
  touches_per_merged: number | null;
  wait_hours_median: number | null;
  revert_rate: number | null;
  reverted_or_fixed: number;
}

/** The figures of the items finished in the period; each change is from the period of the same length before it. */
export interface EfficiencyPeriod {
  finished: number;
  finished_change: number | null;
  tokens: EfficiencyFigure;
  total: EfficiencyFigure;
  agent: EfficiencyFigure;
  waiting: EfficiencyFigure;
  owner: EfficiencyOwner;
  slowest: EfficiencyItem[];
  costliest: EfficiencyItem[];
  trend: { step: "hour" | "day" | "week"; points: EfficiencyTrendPoint[] };
}

/** One tier's merge record (tier null: untiered) and the auto-merge rule's result; read-only, nothing merges on it. */
export interface EfficiencyTierMerges {
  tier: number | null;
  /** Merges in the last 30 days. */
  merged: number;
  reverted_or_fixed: number;
  /** Explicit owner verdicts other than accept on those merges. */
  not_accept: number;
  /** The merges the rule read: the tier's last 50 at most. */
  sample: number;
  sample_bad: number;
  sample_critical: number;
  rule: "met" | "not_met" | "too_few" | "never";
  qualifies: boolean;
}

/** A figure the store does not keep (src/core/capacity.ts NOT_RECORDED); never shown as 0. */
export type NotRecorded = "not recorded";

/** One cause of waiting: its hours, and its share of the counted hours (null: counted on another item). */
export interface EfficiencyWaitCause { hours: number; share: number | null; counted: boolean }

/** The waiting hours by cause; a cause with no interval is null (no data). */
export interface EfficiencyWaits {
  hours: number;
  causes: Record<string, EfficiencyWaitCause | null>;
}

export interface EfficiencyCapacityHour { start: string; available: number | NotRecorded; busy: number; utilization: number | null | NotRecorded }

/** Lane use: busy ÷ available lane-hours (null: no lanes), hour by hour, and busy hours per run kind. */
export interface EfficiencyCapacity {
  available_lane_hours: number | NotRecorded;
  busy_lane_hours: number;
  utilization: number | null | NotRecorded;
  hours: EfficiencyCapacityHour[];
  busy_by_kind: Record<string, number>;
}

/** Why queued runs waited: hours by cause (a cause the store does not keep is "not recorded"). */
export interface EfficiencyRunWaits {
  runs: number;
  hours: number;
  causes: Record<string, { hours: number; by_kind: Record<string, number> } | NotRecorded>;
}

export interface EfficiencyFailure { error_code: string; failure_class: string | null; count: number; worker_hours: number }

/** A file at or over the hotspot threshold; a null count is not known. */
export interface EfficiencyHotspotFile { path: string; runs: number; merged_items: number | null; holds: number | null }

export interface EfficiencyView {
  as_of: string;
  hours: EfficiencyChart;
  days: EfficiencyChart;
  weeks: EfficiencyChart;
  /** The period the figures cover, [from, to), and the start of the one before it (ISO times). */
  range: { from: string; to: string; previous_from: string };
  period: EfficiencyPeriod;
  left_out: { total: number; cancelled: number; rejected: number; failed: number };
  runs_without_usage: number;
  /** Tiers 1–5, then untiered. */
  merges: EfficiencyTierMerges[];
  /** The waiting of every item open in the period, by cause. */
  flow: { waits: { open: EfficiencyWaits } };
  capacity: EfficiencyCapacity;
  run_waits: EfficiencyRunWaits;
  failures: { by_code: EfficiencyFailure[] };
  /** The files with at least `threshold` runs in the period, most runs first. */
  hotspots: { threshold: number; files: EfficiencyHotspotFile[] };
}

/** The period asked for: a duration ending now ("24h", "7d") or explicit ISO times. */
export type EfficiencyRange = { range: string } | { from: string; to: string };

/** The figures over `r`, read again every minute while the tab is open. */
export const useEfficiency = (r: EfficiencyRange) =>
  useApi<EfficiencyView>(`${EFFICIENCY_API}?${new URLSearchParams("range" in r ? { range: r.range } : { from: r.from, to: r.to }).toString()}`, 60_000);
