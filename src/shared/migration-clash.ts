// The text of a migration timestamp clash that no check ran for (design 04-pre-push-merge-gates), shared by the
// merge queue and the implement run's rename fallback.

/** `other` names who uses the timestamp (already quoted), `free` the next free minute. */
export function clashReason(path: string, stamp: string, other: string, free: string): string {
  return `its migration \`${path}\` uses the timestamp ${stamp}, which ${other} already uses, so no check ran and the change left the merge queue; rename the migration and its test to ${free} (the next free minute), then merge it again`;
}
