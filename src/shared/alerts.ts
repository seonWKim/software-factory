// Alert timing shared by the units that raise alerts.

/** One pattern alerts at most once per this long (the store's dedupe window). */
export const ALERT_DEDUPE_MS = 6 * 3_600_000;
