// The marker of a forge rate limit in a run's failure detail (decided 2026-11-07): the broker writes it, the
// worker reads the reset time back. Kept in core: the marker text names the forge, and runs stored before this
// change carry it, so it cannot change; the error code and claim pause names are in src/shared/policy.ts.

import type { Timestamp } from "../shared/types.js";

const RESETS_AT = "GitHub rate limit, calls resume at ";

/** The broker's message for a forge rate limit: the check or tool, then the reset time the worker reads back. */
export function githubRateLimitMessage(what: string, reset_at: string): string {
  return `${what}: ${RESETS_AT}${reset_at}`;
}

/** The reset time a `githubRateLimitMessage` carries; null when the text carries none. */
export function githubRateLimitReset(detail: string): Timestamp | null {
  const at = detail.split(RESETS_AT)[1]?.split(/\s/)[0] ?? "";
  return at !== "" && Number.isFinite(Date.parse(at)) ? (at as Timestamp) : null;
}
