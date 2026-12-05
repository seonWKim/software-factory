
import type { Run, WorkItem } from "../shared/types.js";
import { type SizeCapChanges, sizeCaps } from "../shared/size-caps.js";
import { dependsOnIds, withDependsOn } from "../shared/stores/coordination.js"; import { type SizeEstimate, type SplitLimits } from "../shared/split-rule.js"; import { type Sizes, atSizeCheckpoint, estimateCap, parseSizeDetail, proposedCap } from "../shared/split-rule.js";

// Split specs (design 2026-11-01): when triage estimates a change near the size caps, it proposes 2 to 4
// ordered phases. On /approve the factory files one sub-issue per phase; each later phase is held until the
// one before it closes as completed. Pure: the controller does the I/O.

/** blocked_reason of an item whose implement run's diff was over its caps (the `too_large` phase). */
export const TOO_LARGE = "run_failed:implement:diff_too_large";

/** An `/approve` over the item's caps: where, the size it approves, the caps in force, the project's caps and the proposed one-time cap. */
export interface OverCap {
  at: "spec" | "too_large";
  sizes: Sizes;
  caps: SplitLimits;
  project_cap: SplitLimits;
  one_time_cap: SplitLimits;
}

/**
 * Whether an `/approve` on `it` approves a change over its size caps (design 04-split-specs, 2026-11-24): at `too_large`,
 * the blocked diff's size from its run's failure detail (`{ sizes: null }` when the run recorded none); at the spec gate,
 * a spec at its size checkpoint (`spec`, the latest), its estimate. Null for any other approval. `settings` holds the
 * project's caps; the caps in force are the item's (`sizeCaps` over its state changes, `changes`).
 */
export function overCap(
  it: Pick<WorkItem, "stage" | "blocked_reason">, runs: readonly Run[], changes: SizeCapChanges,
  spec: (SizeEstimate & { phases?: readonly unknown[] }) | null, settings: SplitLimits,
): OverCap | { sizes: null } | null {
  const caps = sizeCaps(changes, settings), project_cap = sizeCaps([], settings);
  const over = (at: OverCap["at"], sizes: Sizes): OverCap =>
    ({ at, sizes, caps, project_cap, one_time_cap: at === "spec" ? estimateCap(sizes, caps) : proposedCap(sizes, caps) });
  if (it.blocked_reason === TOO_LARGE) {
    const run = runs.filter((r) => r.kind === "implement" && r.outcome?.status === "failed" && r.outcome.error_code === "diff_too_large").at(-1);
    const sizes = run?.outcome?.status === "failed" ? parseSizeDetail(run.outcome.detail) : null;
    return sizes ? over("too_large", sizes) : { sizes: null };
  }
  const atGate = it.stage === "READY" && (it.blocked_reason === "spec_pending" || it.blocked_reason === "max_revisions");
  return atGate && spec && atSizeCheckpoint(spec, caps) ? over("spec", { lines: spec.estimated_lines, files: spec.estimated_files }) : null;
}

