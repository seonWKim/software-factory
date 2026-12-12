// Host memory alarms (design 05-alarms). A pure step on the poll: `load` reads this computer once per 10-minute
// slot (the selected HostMetrics plugin, docs/plugins/host-metrics.md) when the slot has no stored sample, applies
// the two rules (rules.ts) to it and the samples of the last 24 hours, scans each new alarm's detail and finds the
// open host alarms back under their limit; `decide` stores the sample (pruning old ones), the alerts and the clears.

import { ALERT_DEDUPE_MS } from "../../../shared/alerts.js";
import { hostSampleSlot } from "../../../shared/host-sample-slot.js";
import type { Tick } from "../../../shared/ticks/tick-generator.js";
import type { UserId } from "../../../shared/types.js";
import type { ControllerReader, ControllerWrite } from "../kernel.js";
import type { ControllerDecision, Ctx } from "../context.js";
import { controllerUnit } from "../context.js";
import { SYSTEM } from "../support.js";
import { DAY_MS, type NewAlert, SWAP_KEY, hostAlarms } from "./rules.js";

type HostSample = Extract<ControllerWrite, { kind: "host_sample" }>["sample"];

declare module "../../../core/controller-deps.js" {
  interface ControllerDeps {
    /** The selected `plugins.host_metrics` (a HostMetrics), built once by compose.ts. Absent: no host is read. */
    host_metrics?: { sample(exclude_pids: readonly number[]): Promise<HostSample | null> };
  }
}

/** Most alerts read to find the open host alarms, as the status views read (src/ui/alarms.ts). */
const ALERTS_READ = 100;

type Loaded = { sample: HostSample; retention_ms: number; alerts: NewAlert[]; clear: string[] } | null;

export class HostMetricsUnit {
  constructor(private readonly c: Ctx) {}

  async load(r: ControllerReader, tick: Tick): Promise<Loaded> {
    const metrics = this.c.k.d.host_metrics;
    if (!metrics) return null;
    const now = Date.parse(tick.now);
    const slot_at = hostSampleSlot(now);
    const stored = await r.listHostSamples(DAY_MS);
    if (stored[0]?.slot_at === slot_at) return null;
    // What this machine's live workers started for a run or a check comes and goes with the work: it is not counted.
    const workers = (await r.listWorkerProcesses(this.c.k.cfg.lease_ms)).filter((w) => w.host === this.c.k.d.git_host?.id);
    const sample = await metrics.sample(workers.map((w) => w.pid));
    if (!sample) return null;
    const v = this.c.k.live.values();
    const found = hostAlarms([{ ...sample, slot_at, sampled_at: tick.now }, ...stored], now, {
      swap_pct: v.host_swap_limit_pct, swap_samples: v.host_swap_samples, process_gb: v.host_process_limit_gb, growth_gb_per_day: v.host_process_growth_gb_per_day,
    });
    // The newest alert of each host key, while not dismissed since it was raised.
    const open = new Map<string, { id: string; created_at: string }>();
    const seen = new Set<string>();
    for (const a of await r.listAlerts({ limit: ALERTS_READ })) {
      if ((a.pattern !== "host_swap" && a.pattern !== "host_process_memory") || seen.has(a.pattern_key)) continue;
      seen.add(a.pattern_key);
      if (a.dismissed_at === undefined || a.dismissed_at < a.created_at) open.set(a.pattern_key, a);
    }
    const alerts: NewAlert[] = [];
    for (const a of found.alerts) {
      const o = open.get(a.pattern_key);
      if (o && Date.parse(o.created_at) > now - ALERT_DEDUPE_MS) continue; // raised already; the store would dedupe it
      alerts.push({ ...a, detail: (await r.scan("ui", a.detail ?? "")).clean ? a.detail : null });
    }
    const breached = new Set(found.alerts.map((a) => a.pattern_key));
    const clear = [...open].filter(([key]) => !breached.has(key) && (key !== SWAP_KEY || found.swap_under)).map(([, a]) => a.id);
    return { sample, retention_ms: v.host_samples_retention_days * DAY_MS, alerts, clear };
  }

  decide(l: Loaded): ControllerDecision {
    if (l === null) return { writes: [] };
    const writes: ControllerWrite[] = [{ kind: "host_sample", sample: l.sample, retention_ms: l.retention_ms }];
    for (const alert of l.alerts) writes.push({ kind: "alert", alert, dedupe_ms: ALERT_DEDUPE_MS });
    for (const alert_id of l.clear) writes.push({ kind: "host_alert_clear", alert_id, actor: SYSTEM.id as UserId });
    return { writes };
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "host-metrics": HostMetricsUnit;
  }
}

export default controllerUnit({
  name: "host-metrics",
  create: (c: Ctx) => new HostMetricsUnit(c),
  steps: [
    {
      name: "host memory", every: "poll", order: 71,
      load: (u, r, tick) => u.load(r, tick),
      decide: (u, loaded: Loaded) => u.decide(loaded),
    },
  ],
});
