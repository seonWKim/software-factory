// The two host memory rules (design 05-alarms): pure, over the samples newest first. Each breach is one alert to
// store; its detail is not scanned yet (the unit scans it).

import type { ControllerReader, ControllerWrite } from "../kernel.js";

export type NewAlert = Extract<ControllerWrite, { kind: "alert" }>["alert"];
type StoredHostSample = Awaited<ReturnType<ControllerReader["listHostSamples"]>>[number];
type HostProcess = StoredHostSample["processes"][number];

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
const MB_PER_GB = 1024;

/** The limits, from the five host settings. */
export interface HostLimits {
  swap_pct: number;
  swap_samples: number;
  process_gb: number;
  growth_gb_per_day: number;
}

/** How to bring a known process back down, added to its alarm's detail (docs/improvements/2026-12-06-swap.md). */
const RESTART: Readonly<Record<string, string>> = { fseventsd: "sudo killall fseventsd" };

export const SWAP_KEY = "host_swap";
export const processKey = (name: string) => `host_process_memory:${name}`;

const gb = (mb: number) => (mb / MB_PER_GB).toFixed(1);
/** Swap in use as a percent of swap; null when the host has no swap. */
const swapPct = (s: StoredHostSample) => (s.swap_total_mb > 0 ? (s.swap_used_mb / s.swap_total_mb) * 100 : null);
const over = (s: StoredHostSample, l: HostLimits) => (swapPct(s) ?? 0) > l.swap_pct;
/** One process in two samples. A sample stored before 2026-12-12 has no pid, so nothing matches it. */
const same = (p: HostProcess, q: HostProcess) => q.pid === p.pid && q.started === p.started;
/** A growth alarm also needs this much real increase in the one process, so a warm-up hour is not scaled to a day. */
const MIN_GROWTH_MB = 1024;
const span = (hours: number) => (Math.round(hours) === 1 ? "the last hour" : `the last ${Math.round(hours)} hours`);

/**
 * The breaches in `samples` (newest first) as of `now`, and whether the newest swap reading is back under its limit.
 * host_swap: the `swap_samples` newest all over `swap_pct`. host_process_memory, for one process of the newest sample,
 * never the sum of a name: its resident memory over `process_gb`, or its growth over the last 24 hours, scaled to a
 * day, over `growth_gb_per_day`; growth needs two samples of that process at least an hour apart and a rise of at least 1 GB. One alert per name:
 * the breaching process with the most memory.
 */
export function hostAlarms(samples: readonly StoredHostSample[], now: number, l: HostLimits): { alerts: NewAlert[]; swap_under: boolean } {
  const newest = samples[0];
  if (!newest) return { alerts: [], swap_under: false };
  const alerts: NewAlert[] = [];
  const recent = samples.slice(0, l.swap_samples);
  if (recent.length === l.swap_samples && recent.every((s) => over(s, l))) {
    alerts.push({
      pattern: "host_swap", pattern_key: SWAP_KEY, error_code: "swap_over_limit", count: l.swap_samples,
      detail: `${gb(newest.swap_used_mb)} of ${gb(newest.swap_total_mb)} GB of swap in use (${Math.round(swapPct(newest)!)}%), over ${l.swap_pct}% in the last ${l.swap_samples} checks`,
    });
  }
  const day = samples.filter((s) => Date.parse(s.sampled_at) > now - DAY_MS);
  for (const p of newest.processes) {
    if (alerts.some((a) => a.pattern_key === processKey(p.name))) continue;
    const oldest = day.findLast((s) => s.processes.some((q) => same(p, q)))!;
    const first = oldest.processes.find((q) => same(p, q))!;
    const hours = (Date.parse(newest.sampled_at) - Date.parse(oldest.sampled_at)) / HOUR_MS;
    const per_day = hours >= 1 ? ((p.rss_mb - first.rss_mb) / hours) * 24 : 0;
    const big = p.rss_mb > l.process_gb * MB_PER_GB;
    const grows = per_day > l.growth_gb_per_day * MB_PER_GB && p.rss_mb - first.rss_mb >= MIN_GROWTH_MB;
    if (!big && !grows) continue;
    const what = big
      ? `${p.name} holds ${gb(p.rss_mb)} GB of memory, over the ${l.process_gb} GB limit`
      : `${p.name} grew ${gb(per_day)} GB a day over ${span(hours)}, over the ${l.growth_gb_per_day} GB a day limit (it holds ${gb(p.rss_mb)} GB)`;
    const restart = RESTART[p.name];
    alerts.push({
      pattern: "host_process_memory", pattern_key: processKey(p.name), error_code: big ? "memory_over_limit" : "memory_growing",
      count: Math.round(p.rss_mb / MB_PER_GB), detail: restart ? `${what}. Restart it: \`${restart}\`` : what,
    });
  }
  const pct = swapPct(newest);
  return { alerts, swap_under: pct === null || pct <= l.swap_pct };
}
