// GET /api/v1/efficiency?range= | ?from=&to= (design 06-efficiency): finished items per hour, day and week, and the
// token and time figures per finished item over a chosen period (src/core/time-range.ts; 7 days by default) against
// the period of the same length before it, and the flow figures (lead time, time per stage, waiting time by cause),
// from src/core/efficiency.ts. Served as the `efficiency.read` capability (src/api/capabilities/status.ts). Read-only: server.ts answers 405 to any other
// method; 400 for a bad or too long period. Store reads only (merge evaluations, closed items, their runs and state
// changes); the titles of the period's listed items pass the Withholder, as on every other route. `merges` is the per-tier merge record and rule, the same as `factory stats`.
// `capacity`, `run_waits`, `failures` and `files` are src/core/capacity.ts's blocks over the same period; a figure
// whose source rows are not kept reads "not recorded". `hotspots` lists the files at or over the stored
// `conflict_hotspot_threshold`.

import { EFFICIENCY_DEFAULT_RANGE, type EfficiencyStore, type ItemFigures, hotspotFiles, readEfficiency } from "../core/efficiency.js";
import type { WorkersBase } from "../core/capacity.js";
import { type SettingsBase, effectiveSetting, resolveSettings } from "../core/settings.js";
import { collectTierMerges } from "../core/stats.js";
import { parseTimeRange } from "../core/time-range.js";
import type { FactoryStore } from "../interfaces/factory-store.js";

/** No config file values: the threshold comes from the stored override or the built-in default. */
const NO_FILE: SettingsBase = { file: {}, layers: { defaults: {}, projects: {} } };

interface EfficiencyCtx {
  store: EfficiencyStore & Pick<FactoryStore, "listSettingOverrides">;
  /** The value, or the withheld marker. */
  text(value: string): Promise<string>;
  now: Date;
  /** The `workers` value with no override and its cap; absent: not known, so lane-hours available are not recorded. */
  workers?: WorkersBase;
}

/** Answers one GET: 200 with the figures, or 400 for a bad period. */
export async function efficiency(c: EfficiencyCtx, params: URLSearchParams): Promise<{ status: number; value: unknown }> {
  const range = parseTimeRange(params, c.now.getTime(), EFFICIENCY_DEFAULT_RANGE);
  if ("error" in range) return { status: 400, value: { error: range.error } };
  const e = await readEfficiency(c.store, c.now, range, c.workers);
  const titled = (list: readonly ItemFigures[]) => Promise.all(list.map(async (f) => ({ ...f, title: f.title ? await c.text(f.title) : null })));
  const period = { ...e.period, slowest: await titled(e.period.slowest), costliest: await titled(e.period.costliest) };
  const merges = await collectTierMerges(c.store);
  // The files at or over `conflict_hotspot_threshold`: its stored override (`factory settings set`), else the default.
  const threshold = effectiveSetting(resolveSettings(NO_FILE, await c.store.listSettingOverrides()), "conflict_hotspot_threshold").value;
  const hotspots = { threshold, files: hotspotFiles(e.files, threshold) };
  return { status: 200, value: { as_of: c.now.toISOString(), ...e, period, merges, hotspots } };
}
