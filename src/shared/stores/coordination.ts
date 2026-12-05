// Store contract types split out of src/core/coordination.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { DependencyKind } from "../types.js";

/**
 * `hold_policy` (design §5, issue #314): what a cost hold does. `hold` keeps the run queued until `/approve`;
 * `run_after_minutes` (the default, 120 minutes since 2026-11-23) claims it once it has been held `minutes`; `run`
 * claims it at once. Settable live.
 */
export type HoldPolicy = { mode: "hold" } | { mode: "run_after_minutes"; minutes: number } | { mode: "run" };

/** `hotspot_mode`: `policy` (default) lets a hotspot hold follow `hold_policy`; `hold` always keeps it held. */
export const HOTSPOT_MODES = ["policy", "hold"] as const;

export type HotspotMode = (typeof HOTSPOT_MODES)[number];

export interface CoordinationSettings {
  /** `max_coordination_cost`: a cost at or above it holds the run. */
  max_cost: number;
  /** `hotspot_paths`: files (or folders ending in `/`) with the fixed weight below. */
  hotspots: readonly string[];
  /** `hotspot_weight`: the fixed weight of a hotspot. */
  hotspot_weight: number;
  /** `mechanical_paths`: files (or folders ending in `/`) weighed `mechanical_weight`, never hotspots. */
  mechanical: readonly string[];
  /** `mechanical_weight`: above 0, below 1.0. */
  mechanical_weight: number;
  /** `hold_policy`: what a cost hold does (issue #314). */
  hold_policy: HoldPolicy;
  /** `hotspot_mode`: whether a hold on a hotspot follows `hold_policy` or always stays held. */
  hotspot_mode: HotspotMode;
  /** `conflict_window_days`: the claim counts only conflicts recorded this many days before it (design 05-dependencies). */
  conflict_window_days: number;
}

/** A dependency link a source found, before the controller stores it as an edge. */
export interface DependencyLink {
  depends_on: string;
  kind: DependencyKind;
}
