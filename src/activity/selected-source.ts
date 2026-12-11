// The activity source that is on (design 08-activity): ActivitySource is an integration, so the runtime `integrations`
// entry's `activity_source` names it, else the config's `plugins.activity_source` the caller carries, else none. The
// one place that reads it: the intake, the pairing and day.* (src/api/capabilities/activity.ts) and automation.run's
// Confirm (src/api/capabilities/automation.ts) each call it per request, reading the setting through effectiveGlobal
// as the steps settings are read, so day.select-source applies on the next request with no restart. Nothing is held.
// The settings module is imported inside the call, so scripts/gen-api.mjs, which loads the capability files, never loads it.

import type { UiDeps } from "../ui/deps.js";

/** The on source's name: the `integrations` entry's activity_source, else `configured`; null when neither names one. */
export async function selectedActivitySource(d: UiDeps, configured: string | null | undefined): Promise<string | null> {
  const { effectiveGlobal } = await import("../ui/settings-api.js");
  const entries = (await effectiveGlobal(d, "integrations")).value;
  return entries.activity_source ?? configured ?? null;
}
