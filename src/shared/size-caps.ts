// An item's size caps: the config's, or a one-time cap an over-cap approval set (design 04-split-specs).

import type { StateChange, WorkItemId } from "./types.js";
import type { SplitLimits } from "./split-rule.js";

/** What a size reader needs of an item's history: its state changes, in order (the store's `listStateChanges`). */
export type SizeCapChanges = readonly Pick<StateChange, "detail">[];

/** The item's one-time cap: the `one_time_cap` of its latest `size_cap_approved` record, or null for none (or one unreadable). */
export function oneTimeCap(changes: SizeCapChanges): SplitLimits | null {
  const raw = changes.filter((c) => typeof c.detail?.[SIZE_CAP_APPROVED] === "string").at(-1)?.detail?.[SIZE_CAP_APPROVED];
  if (typeof raw !== "string") return null;
  try {
    const cap = (JSON.parse(raw) as Partial<SizeCapApproval>).one_time_cap;
    return cap && Number.isFinite(cap.max_diff_lines) && Number.isFinite(cap.max_diff_files) ? cap : null;
  } catch {
    return null;
  }
}

/** The item's size caps: the one-time cap of its latest `size_cap_approved` record when it has one, else the project settings' caps. */
export function sizeCaps(changes: SizeCapChanges, settings: SplitLimits): SplitLimits {
  const caps = oneTimeCap(changes) ?? settings;
  return { max_diff_lines: caps.max_diff_lines, max_diff_files: caps.max_diff_files };
}

/** `sizeCaps` for an item read from the store: its state changes, then its caps over `settings` (its project's). */
export async function itemSizeCaps(
  store: { listStateChanges(id: WorkItemId): Promise<readonly StateChange[]> }, id: WorkItemId, settings: SplitLimits,
): Promise<SplitLimits> {
  return sizeCaps(await store.listStateChanges(id), settings);
}

/** The detail key, on the transition that applies an over-cap `/approve`, that holds its record (JSON, `SizeCapApproval`). */
export const SIZE_CAP_APPROVED = "size_cap_approved";

/** What an over-cap `/approve` stores: who approved it, the size it approved, the project's caps, the one-time cap and the note saying why. */
export interface SizeCapApproval {
  actor: string;
  sizes: { lines: number; files: number };
  project_cap: SplitLimits;
  one_time_cap: SplitLimits;
  note: string;
}
