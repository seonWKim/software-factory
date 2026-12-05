// The one word a reader of the source can act on for a work item (split from src/core/status-label.ts, which
// derives it from the item's phase).

/**
 * Where a work item stands, as one word a reader of the source can act on. Sources show it (e.g. one
 * status label on the issue and on its PR, see SourceAdapter.setStatus). Exactly one applies at a time.
 */
export type WorkStatus =
  | "triaging"
  | "needs_approval"
  | "implementing"
  | "in_review"
  | "ready_to_merge"
  | "needs_human"
  | "done"
  | "rejected";

export const WORK_STATUSES: readonly WorkStatus[] = [
  "triaging",
  "needs_approval",
  "implementing",
  "in_review",
  "ready_to_merge",
  "needs_human",
  "done",
  "rejected",
];
