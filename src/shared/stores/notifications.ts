// Store contract types split out of src/core/notifications.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp } from "../types.js";

/** What an item waits on the owner for, from its blocked_reason: the needs-you kinds. */
export const WAIT_KINDS = ["spec", "merge", "failure", "other"] as const;

/** An item closed: merged, rejected or dropped. */
export const FINISHED_KIND = "finished";

/** Every kind `notice_kinds` turns on or off. */
export const NOTICE_KINDS = [...WAIT_KINDS, FINISHED_KIND] as const;

export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** The kind of the one notice that covers the notices quiet hours held. */
export const SUMMARY_KIND = "summary";

export interface Notice {
  /** The waiting item, or SUMMARY_ITEM for a summary. */
  work_item_id: string;
  /** The ID of the state change that set blocked_on to `human`; for a summary, `quiet:<held_until of what it covers>`. */
  wait_key: string;
  /**
   * `backfill`: a wait the notices migration found already shown on the Needs-you list, stored as delivered. `task`: a
   * plain task's reminder (design 02-tasks), its work_item_id the task's ID, its wait key the task's time.
   */
  kind: NoticeKind | typeof SUMMARY_KIND | "backfill" | "task";
  created_at: Timestamp;
  /** Set when quiet hours held the notice: the end of the window. A held notice is shown only through its summary. */
  held_until: Timestamp | null;
  /** Set by the shell once shown (phase 2). */
  delivered_at: Timestamp | null;
  /** 1 for an item's notice; for a summary, the held notices it covers. */
  count: number;
}

export type NewNotice = Omit<Notice, "delivered_at">;

export interface NoticeStore {
  /** Inserts the notice, or skips it when its (work_item_id, wait_key) is stored; true when it inserted. */
  recordNotice(n: NewNotice): Promise<boolean>;
  /** Every stored notice of these work item IDs (SUMMARY_ITEM for the summaries), delivered or not. Read-only. */
  listNoticesFor(work_item_ids: readonly string[]): Promise<Notice[]>;
  /** The held notices not yet delivered, oldest first. Read-only. */
  listHeldNotices(): Promise<Notice[]>;
  /** What the owner has still to see: undelivered notices quiet hours do not hold, oldest first. Read-only. */
  listPendingNotices(): Promise<Notice[]>;
}
