// The `activity` block of factory.config.json (design 08-activity), kept out of core/config.ts so that file stays
// within its line budget: `retention_days` keeps activity events that many days (0: forever; its setting file holds
// the default, 30); `skip_hosts` and `allow_hosts` are lower-case hosts whose events, and their subdomains', are
// dropped before storage, or, when the allow list is not empty, the only ones stored. Without a `skip_hosts` key the
// skip list is the mail and bank hosts in defaults/activity-skip-hosts.json; an explicit empty list turns it off.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import activityRetention from "../controller/settings/activity-retention-days.setting.js";
import type { LoadedConfig } from "../shared/config-types.js";

/** The checked block, as LoadedConfig holds it (declared there so core imports nothing outside core). */
export type ActivityConfig = NonNullable<LoadedConfig["activity"]>;

/**
 * Hosts whose pages are mail or banking: never stored unless the owner sets their own `skip_hosts`. The list is
 * shipped data, defaults/activity-skip-hosts.json beside src/, found from this file as src/ui/app.ts finds web/dist/
 * (so it is the running version's copy, never the cwd's), and read once at load.
 */
export const DEFAULT_SKIP_HOSTS_FILE = fileURLToPath(new URL("../../defaults/activity-skip-hosts.json", import.meta.url));

/** The host list in `file`: a JSON array of host names; anything else throws, naming the file. */
function readSkipHosts(file: string): string[] {
  const list: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(list) || !list.every((h) => typeof h === "string" && h.trim() !== "")) throw new Error(`${file} must be a list of host names`);
  return list.map((h: string) => h.trim().toLowerCase());
}

export const ACTIVITY_DEFAULTS: ActivityConfig = { retention_days: activityRetention.default as number, skip_hosts: readSkipHosts(DEFAULT_SKIP_HOSTS_FILE), allow_hosts: [] };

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
