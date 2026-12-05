// Store contract types split out of src/core/session.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, WorkItemId } from "../types.js";

/**
 * A waiting `session start --spec <file> --wait` on a NEW item (design 05-interactive-sessions, 2026-11-21): while it
 * holds, no claim takes the item's runs and only `owner` (the waiting session's lease owner) starts a session on it.
 */
export interface SessionReservation { work_item_id: WorkItemId; owner: string; expires_at: Timestamp }

export type ReserveResult =
  | { ok: true; reservation: SessionReservation }
  | { ok: false; reason: "not_found" | "not_new" }
  | { ok: false; reason: "reserved"; reservation: SessionReservation };

/** Every method one transaction under the claim lock; an expired reservation counts as none and is deleted when met. */
export interface SessionReservationStore {
  /** Reserves a NEW item nothing blocks for `owner`, until `ttl_ms` from now. `owner`'s own reservation is kept as it is (no renewal). */
  reserveItem(input: { id: WorkItemId; owner: string; ttl_ms: number }): Promise<ReserveResult>;
  /** The item's reservation in effect, or null. */
  getReservation(id: WorkItemId): Promise<SessionReservation | null>;
  /** Ends `owner`'s reservation of the item; false when `owner` held none in effect. */
  releaseReservation(id: WorkItemId, owner: string): Promise<boolean>;
}
