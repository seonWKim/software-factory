// Store contract types split out of src/core/merge-evaluation.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Tier, Timestamp, VerdictKind, WorkItemId } from "../types.js";

/** One merge and what followed it. */
export interface MergeEvaluation {
  readonly work_item_id: WorkItemId;
  readonly project: string;
  readonly merge_sha: string;
  /** The item's tier at merge time. */
  readonly tier: Tier | null;
  /** The id of who made the merge transition (a user, an agent or `system:*`); never a display name. */
  readonly merged_by: string;
  readonly merged_at: Timestamp;
  /** The item's token_cost at merge time. */
  readonly token_cost: number;
  /** The item's title (free text: egress-scan it before showing it). */
  readonly title: string | null;
  /** Stored `reverted` state changes of the item. */
  readonly reverted: number;
  /** Stored `fixed_forward` state changes of the item. */
  readonly fixed_forward: number;
  /** Stored verdicts of the item (explicit and implicit) by kind. */
  readonly verdicts: Readonly<Record<VerdictKind, number>>;
  /** The item's explicit verdicts (`/verdict` comments, never implicit ones) by kind. */
  readonly explicit: Readonly<Record<VerdictKind, number>>;
  /** The item's explicit verdicts with severity `critical`. */
  readonly critical: number;
  /** A stored audit sample exists for this merge_sha (`controller_audit_samples`). */
  readonly audited: boolean;
}

/** Which merges a read returns: merged at or after a time, within the last `within_ms` of the store's clock, or all (null). */
export type MergeWindow = Timestamp | { readonly within_ms: number } | null;
