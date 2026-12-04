// The `activity` block of factory.config.json (design 08-activity), kept out of core/config.ts so that file stays
// within its line budget: `retention_days` keeps activity events that many days (0: forever; its setting file holds
// the default, 30); `skip_hosts` and `allow_hosts` are lower-case hosts whose events, and their subdomains', are
// dropped before storage, or, when the allow list is not empty, the only ones stored. Without a `skip_hosts` key the
// skip list is the mail and bank hosts below; an explicit empty list turns it off.

import activityRetention from "../controller/settings/activity-retention-days.setting.js";
import type { LoadedConfig } from "../core/config.js";

/** The checked block, as LoadedConfig holds it (declared there so core imports nothing outside core). */
export type ActivityConfig = NonNullable<LoadedConfig["activity"]>;

/** Hosts whose pages are mail or banking: never stored unless the owner sets their own `skip_hosts`. */
const MAIL_AND_BANK_HOSTS = [
  "mail.google.com", "outlook.live.com", "outlook.office.com", "mail.yahoo.com", "mail.proton.me", "kbstar.com", "shinhanbank.com",
  "wooribank.com", "hanabank.com", "ibk.co.kr", "nonghyup.com", "kakaobank.com", "tossbank.com",
];

export const ACTIVITY_DEFAULTS: ActivityConfig = { retention_days: activityRetention.default as number, skip_hosts: MAIL_AND_BANK_HOSTS, allow_hosts: [] };

/** The `activity` block checked: each absent key its default; a bad value throws, naming the key. */
export function activityConfig(raw: unknown): ActivityConfig {
  if (raw === undefined) return ACTIVITY_DEFAULTS;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("activity must be an object");
  const block = raw as Record<string, unknown>;
  const days = block.retention_days ?? ACTIVITY_DEFAULTS.retention_days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0) throw new Error("activity.retention_days must be an integer of 0 or more (0 keeps forever)");
  const hosts = (key: "skip_hosts" | "allow_hosts"): string[] => {
    const v = block[key] ?? ACTIVITY_DEFAULTS[key];
    if (!Array.isArray(v) || !v.every((h) => typeof h === "string" && h.trim() !== "")) throw new Error(`activity.${key} must be a list of host names`);
    return v.map((h: string) => h.trim().toLowerCase());
  };
  return { retention_days: days, skip_hosts: hosts("skip_hosts"), allow_hosts: hosts("allow_hosts") };
}
