// What `factory land` (src/ui/land-api.ts) writes and the land unit (land.unit.ts) reads, defined once here so the two
// never drift. A file of its own, so the dashboard's handler loads no controller code.

/** The reason of the owner's state change that asks for the branch's review and then its entry in the merge queue. */
export const LAND_REQUESTED = "land_requested";

/** The idempotency key of the review run a land request queues: one per item and branch head. */
export const landReviewKey = (id: string, head: string): string => `${id}:review:land:${head}`;
