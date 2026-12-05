// The split rule (design 04-split-specs): when a triage estimate near the size caps must come with 2 to 4 phases,
// and the goal lines a split carries. Pure; the controller's split code (src/core/split.ts) does the I/O.

/**
 * The split threshold, in percent of either cap: an estimate over this share of `max_diff_lines` or of
 * `max_diff_files` must come with phases. The one place it is defined; change it here.
 */
export const SPLIT_PERCENT = 85;

export const MIN_PHASES = 2;

export const MAX_PHASES = 4;

export interface SplitLimits {
  max_diff_lines: number;
  max_diff_files: number;
}

export interface SizeEstimate {
  estimated_lines: number;
  estimated_files: number;
}

/** The line and file counts above which an estimate needs a split: SPLIT_PERCENT of each cap, rounded down. */
export function splitThresholds(limits: SplitLimits): { lines: number; files: number } {
  return {
    lines: Math.floor((limits.max_diff_lines * SPLIT_PERCENT) / 100),
    files: Math.floor((limits.max_diff_files * SPLIT_PERCENT) / 100),
  };
}

/** Whether the estimate is over the threshold of either cap. Exactly at the threshold does not split. */
export function needsSplit(est: SizeEstimate, limits: SplitLimits): boolean {
  const t = splitThresholds(limits);
  return est.estimated_lines > t.lines || est.estimated_files > t.files;
}

/** Why a triage output breaks the split rule, or null when it keeps it. */
export function splitError(est: SizeEstimate, phases: number, limits: SplitLimits): string | null {
  if (!needsSplit(est, limits)) return null;
  if (phases >= MIN_PHASES && phases <= MAX_PHASES) return null;
  const t = splitThresholds(limits);
  return (
    `the estimate (${est.estimated_lines} lines, ${est.estimated_files} files) is over ${SPLIT_PERCENT}% of a cap ` +
    `(${t.lines} lines or ${t.files} files), so it needs ${MIN_PHASES} to ${MAX_PHASES} phases; it has ${phases}`
  );
}

/**
 * A split's goal lines (`goal_done_when`, design 04-split-specs 2026-11-22): what the whole split must do once its
 * phases merged. Absent or empty is none; otherwise non-empty strings, and only on a spec with `phases` phases.
 */
export function parseGoalLines(v: unknown, phases: number): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (v === undefined || (Array.isArray(v) && v.length === 0)) return { ok: true, value: undefined };
  if (!Array.isArray(v) || !v.every((l) => typeof l === "string" && l.trim() !== "")) {
    return { ok: false, error: "goal_done_when: must be a list of non-empty strings" };
  }
  if (phases === 0) return { ok: false, error: "goal_done_when: goal lines belong to a split; leave them out of a spec without phases" };
  return { ok: true, value: v as string[] };
}
