// Store contract types split out of src/core/alarms.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, UserId } from "../types.js";

/** A dismissed alert pattern (design 05-alarms): when, and by whom as an ID, never a display name. */
export interface AlertDismissal {
  pattern_key: string;
  dismissed_at: Timestamp;
  dismissed_by: UserId;
}

/** The store's alarm dismissals (FactoryStore; the SQL store's alerts.ts). */
export interface AlertDismissalStore {
  /**
   * Dismisses the pattern of alert `alert_id` at the store clock's now, by `actor`. Conditional: a pattern already
   * dismissed since its last alert keeps that dismissal (`dismissed: false`). Lifts no hold. Null: no such alert.
   */
  dismissAlert(alert_id: string, actor: UserId): Promise<{ pattern_key: string; dismissed: boolean; dismissed_at: Timestamp } | null>;
  /** The patterns dismissed at or after `since`, newest first. Read-only. */
  listAlertDismissals(since: Timestamp): Promise<AlertDismissal[]>;
}
