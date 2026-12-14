// Alert timing shared by the units that raise alerts.

/** One pattern alerts at most once per this long (the store's dedupe window). */
export const ALERT_DEDUPE_MS = 6 * 3_600_000;

/** How a red_main alert's text ends when the merge was reverted and the checks pass on the reverted tip: main is green again (design 03-risk). */
export const REVERTED_TO_GREEN = "and the checks pass on it";
