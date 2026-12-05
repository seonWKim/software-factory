// Store contract types split out of src/core/stats.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Stage, Tier, VerdictSeverity, WorkItemId, WorkItemOrigin } from "../types.js";

/** One work item as the stats need it: no title, problem or display name. */
export interface StatsRecord {
  id: WorkItemId;
  tier: Tier | null;
  stage: Stage;
  token_cost: number;
  /** One entry per state change whose reason is one of the requested reasons. */
  reasons: string[];
  /** One entry per explicit verdict (`/verdict`) on the item. */
  severities: VerdictSeverity[];
  /** How many implicit verdicts (from PR events) the item has. Absent means 0. */
  implicit?: number;
  /** Absent means `factory`. Adopted items count only in the `adopted` row, never in a tier row. */
  origin?: WorkItemOrigin;
  /** An implicit `changes` verdict (a person's push to the PR) is stored for the item. Absent means false. */
  pushed?: boolean;
  /** The item is CLOSED with close_reason completed. Absent means false. */
  merged?: boolean;
}
