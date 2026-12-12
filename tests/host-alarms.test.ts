import { describe, expect, it } from "vitest";
import { Router, type ControllerUnits } from "../src/controller/index.js";
import { Kernel } from "../src/controller/units/kernel.js";
import { hostAlarms } from "../src/controller/units/host-metrics/rules.js";
import hostMetricsUnit from "../src/controller/units/host-metrics/host-metrics.unit.js";
import type { ControllerDeps } from "../src/core/controller-deps.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoHostMetrics } from "../src/impl/host-metrics/no-host-metrics.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import type { Alert } from "../src/interfaces/factory-store.js";
import type { HostMetrics, HostProcess, HostSample } from "../src/interfaces/host-metrics.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import { alarmText, alarmsFor, openAlarms } from "../src/ui/alarms.js";
import type { Run, WorkItem } from "../src/shared/types.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// Host memory alarms (design 05-alarms): the host-metrics unit reads the host once per 10-minute slot (FakeClock),
// raises host_swap after host_swap_samples readings in a row over host_swap_limit_pct and host_process_memory for a
// process over host_process_limit_gb or growing faster than host_process_growth_gb_per_day, and dismisses each alarm
// on the tick its reading is back under the limit.

const GB = 1024;
const SLOT = 10 * 60_000;
const HOUR = 6 * SLOT;
const HOST = "mac-1";
const SETTINGS = { host_swap_limit_pct: 50, host_swap_samples: 3, host_process_limit_gb: 8, host_process_growth_gb_per_day: 2, host_samples_retention_days: 7 };

/** 52.2 GB of swap, `used_gb` of it in use, and these processes. */
const reading = (used_gb: number, processes: HostProcess[] = []): HostSample => ({
  swap_used_mb: Math.round(used_gb * GB), swap_total_mb: Math.round(52.2 * GB), free_memory_percent: 20, processes,
});
/** One process holding `gb`; the same pid and start time in two readings is the same process. */
const proc = (name: string, gb: number, pid = 301, started = "Sat Dec 12 09:00:00 2026"): HostProcess => ({ pid, started, name, rss_mb: Math.round(gb * GB), compressed_mb: 0 });

/** Plays back the readings `next` is set to, one per sample() call. */
class Readings implements HostMetrics {
  next: HostSample | null = null;
  async sample() { return this.next; }
}

async function controller(metrics: HostMetrics) {
  const { store: s, clock } = await newStore(new FakeClock(new Date("2026-12-12T00:00:00.000Z")));
  const store = s as SqlFactoryStore;
  const deps = { store, clock, config, scanner: cleanScanner, log: silent, auth: {}, settings: { values: () => SETTINGS, config: () => config }, host_metrics: metrics, git_host: { id: HOST, flush_all: true } } as unknown as ControllerDeps;
  const none = async () => { throw new Error("no message is written"); };
  const k = new Kernel(deps, { record: none, announce: none, emit: none, actions: none, byKey: none }, { beforeMerge: none });
  const r = new Router([hostMetricsUnit] as unknown as ControllerUnits, k, {
    kinds: [], messages: [], guard: async (_w, fn) => fn(), reader: k.reader, commit: (d) => k.commit(d), now: () => tickAt("event", 1, clock.now().getTime()),
  });
  /** One poll at the clock's time. */
  const poll = () => r.step("host memory", tickAt("poll", 1, clock.now().getTime()));
  /** The next slot's poll. */
  const later = async (ms = SLOT) => { clock.advance(ms); await poll(); };
  const alerts = async (): Promise<Alert[]> => store.listAlerts({ limit: 100 });
  const open = async () => (await openAlarms(store, clock.now())).map((a) => a.pattern_key);
  return { store, clock, poll, later, alerts, open };
}

describe("host_swap", () => {
  it("raises one alarm after 3 readings in a row over 50%, and clears it on the tick swap is back under", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(51.4);
    await c.poll();
    await c.later();
    expect(await c.alerts()).toEqual([]);
    await c.later();
    const [swap] = await c.alerts();
    expect(swap).toMatchObject({ pattern: "host_swap", pattern_key: "host_swap", count: 3 });
    expect(swap!.detail).toBe("51.4 of 52.2 GB of swap in use (98%), over 50% in the last 3 checks");
    await c.later();
    expect(await c.alerts()).toHaveLength(1); // still over: no second alert
    m.next = reading(4.5);
    await c.later();
    expect(await c.open()).toEqual([]);
  });

  it("does not raise on 2 readings over the limit, or when the host has no swap", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(40);
    await c.poll();
    await c.later();
    m.next = reading(10);
    await c.later();
    m.next = { ...reading(0), swap_total_mb: 0 };
    for (let i = 0; i < 3; i++) await c.later();
    expect(await c.alerts()).toEqual([]);
  });

  it("does not read the host twice in one slot", async () => {
    let calls = 0;
    const c = await controller({ sample: async () => (calls++, reading(1)) });
    await c.poll();
    await c.later(SLOT / 2);
    expect(calls).toBe(1);
  });
});

describe("host_process_memory", () => {
  it("names a process at 9 GB in its key and detail; the stored sample holds no command line", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("node", 9)]);
    await c.poll();
    expect(await c.alerts()).toMatchObject([{ pattern: "host_process_memory", pattern_key: "host_process_memory:node", error_code: "memory_over_limit", count: 9, detail: "node holds 9.0 GB of memory, over the 8 GB limit" }]);
    const rows = (await c.store.listTableRows({ table: "controller_host_samples" }))!.rows;
    expect(JSON.parse(String(rows[0]!.processes))).toEqual([{ pid: 301, started: "Sat Dec 12 09:00:00 2026", name: "node", rss_mb: 9 * GB, compressed_mb: 0 }]);
  });

  it("raises for a process growing 2.5 GB a day, but not from two readings under an hour apart", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("fseventsd", 1)]);
    await c.poll();
    m.next = reading(1, [proc("fseventsd", 2)]);
    await c.later(); // +1 GB in 10 minutes: too short a span to scale to a day
    expect(await c.alerts()).toEqual([]);
    m.next = reading(1, [proc("fseventsd", 2.25)]);
    await c.later(12 * 3_600_000 - SLOT); // +1.25 GB in 12 hours: 2.5 GB a day
    const [a] = await c.alerts();
    expect(a).toMatchObject({ pattern_key: "host_process_memory:fseventsd", error_code: "memory_growing" });
    expect(a!.detail).toContain("fseventsd grew 2.5 GB a day over the last 12 hours");
  });

  it("a process that gains 100 MB in its first hour and then stays flat raises nothing", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("fseventsd", 1)]);
    await c.poll();
    m.next = reading(1, [proc("fseventsd", 1.1)]);
    await c.later(3_600_000); // +100 MB in an hour: 2.4 GB a day, but far under 1 GB of growth
    expect(await c.alerts()).toEqual([]);
    await c.later(3_600_000);
    await c.later(3_600_000);
    expect(await c.alerts()).toEqual([]);
  });

  it("a process that gains 100 MB in its first hour and keeps growing past 1 GB raises memory_growing", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("fseventsd", 1)]);
    await c.poll();
    m.next = reading(1, [proc("fseventsd", 1.1)]);
    await c.later(3_600_000);
    expect(await c.alerts()).toEqual([]);
    m.next = reading(1, [proc("fseventsd", 2.1)]);
    await c.later(4 * 3_600_000); // +1.1 GB in 5 hours
    expect(await c.alerts()).toMatchObject([{ pattern_key: "host_process_memory:fseventsd", error_code: "memory_growing" }]);
  });

  it("many short-lived processes of one name that come and go raise nothing, however much they hold together", async () => {
    const m = new Readings();
    const c = await controller(m);
    for (let slot = 0; slot <= 12; slot++) {
      // 2 test runs' worth of node at first, 5 at the end: 1 GB to 10 GB in two hours, no process over 2 GB.
      const n = 2 + Math.floor(slot / 4);
      m.next = reading(1, Array.from({ length: n }, (_, i) => proc("node", 0.5 + slot / 8, 1000 + slot * 10 + i, `Sat Dec 12 ${9 + slot}:00:00 2026`)));
      await c.later();
    }
    expect(await c.alerts()).toEqual([]);
  });

  it("a reused pid is another process: its start time tells them apart", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("java", 0.2, 500, "Sat Dec 12 09:00:00 2026")]);
    await c.poll();
    m.next = reading(1, [proc("java", 3, 500, "Sat Dec 12 10:30:00 2026")]);
    await c.later(2 * HOUR);
    expect(await c.alerts()).toEqual([]);
  });

  it("follows one growing process among others of its name, and says 'the last hour' for a one-hour span", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("node", 3, 11), proc("node", 1, 12)]);
    await c.poll();
    m.next = reading(1, [proc("node", 3, 11), proc("node", 2, 12)]);
    await c.later(HOUR);
    const [a, ...rest] = await c.alerts();
    expect(rest).toEqual([]);
    expect(a!.detail).toBe("node grew 24.0 GB a day over the last hour, over the 2 GB a day limit (it holds 2.0 GB)");
  });

  it("two processes of one name over the limit are one alarm, naming the larger", async () => {
    const limits = { swap_pct: 50, swap_samples: 3, process_gb: 8, growth_gb_per_day: 2 };
    const at = "2026-12-12T00:00:00.000Z";
    const { alerts } = hostAlarms([{ ...reading(1, [proc("node", 10, 11), proc("node", 9, 12)]), slot_at: at, sampled_at: at }], Date.parse(at), limits);
    expect(alerts.map((a) => a.detail)).toEqual(["node holds 10.0 GB of memory, over the 8 GB limit"]);
  });

  it("a sample stored before processes had a pid is matched by nothing and left as it is", async () => {
    const m = new Readings();
    const c = await controller(m);
    const old = [{ name: "node", rss_mb: 100, compressed_mb: 0 }];
    await c.store.writeHostSample(reading(1, old as unknown as HostProcess[]));
    m.next = reading(1, [proc("node", 3)]);
    await c.later(2 * HOUR);
    expect(await c.alerts()).toEqual([]);
    expect((await c.store.listHostSamples(86_400_000)).at(-1)!.processes).toEqual(old);
  });

  it("asks the host to leave out what this machine's live workers started, and no other worker's", async () => {
    const asked: (readonly number[])[] = [];
    const c = await controller({ sample: async (exclude_pids) => (asked.push(exclude_pids), reading(1)) });
    const worker = (pid: number, host: string) =>
      c.store.reportWorkerProcess({ process_id: `${host}:${pid}`, pid, host, slots: 1, max_slots: 1, busy: 0, index_base: 0, started_at: c.clock.now().toISOString() as Run["created_at"] });
    await worker(40, HOST); // dead by the next poll: its row is older than lease_ms
    c.clock.advance(config.lease_ms + 1);
    await worker(41, HOST);
    await worker(42, "mac-2");
    await c.poll();
    expect(asked).toEqual([[41]]);
  });

  it("carries the fseventsd restart text, which the egress scan keeps", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(51.4, [proc("fseventsd", 61)]);
    await c.poll();
    const [a] = await c.alerts();
    expect(a!.detail).toBe("fseventsd holds 61.0 GB of memory, over the 8 GB limit. Restart it: `sudo killall fseventsd`");
    expect((await cleanScanner.scan("ui", a!.detail!)).clean).toBe(true);
  });

  it("clears one process alone when it is back under, and its next breach stores a new alert at once", async () => {
    const m = new Readings();
    const c = await controller(m);
    m.next = reading(1, [proc("fseventsd", 61), proc("node", 9, 302)]);
    await c.poll();
    expect((await c.open()).sort()).toEqual(["host_process_memory:fseventsd", "host_process_memory:node"]);
    m.next = reading(1, [proc("fseventsd", 0.002), proc("node", 9, 302)]);
    await c.later();
    expect(await c.open()).toEqual(["host_process_memory:node"]);
    m.next = reading(1, [proc("fseventsd", 9), proc("node", 9, 302)]);
    await c.later(); // well inside the 6-hour dedupe window
    expect((await c.open()).sort()).toEqual(["host_process_memory:fseventsd", "host_process_memory:node"]);
    expect((await c.alerts()).filter((a) => a.pattern_key === "host_process_memory:fseventsd")).toHaveLength(2);
  });
});

describe("no host metrics", () => {
  it("the none plugin stores no sample and raises nothing", async () => {
    const c = await controller(new NoHostMetrics());
    await c.poll();
    await c.later();
    expect(await c.alerts()).toEqual([]);
    expect((await c.store.listHostSamples(86_400_000))).toEqual([]);
  });
});

describe("alarmText", () => {
  const alert = (pattern: Alert["pattern"], pattern_key: string): Alert => ({ id: "al_1", pattern, pattern_key, error_code: "x", count: 61, detail: "fseventsd holds 61.0 GB", created_at: "2026-12-12T00:00:00.000Z" as Alert["created_at"] });

  it("names each host alarm in plain words, with no command line, process id or code name", () => {
    const swap = alarmText(alert("host_swap", "host_swap"));
    const proc = alarmText(alert("host_process_memory", "host_process_memory:fseventsd"));
    expect(swap).toBe("Alarm: this computer is short of memory: swap stayed over its limit; close programs you do not need, or restart the one that grew");
    expect(proc).toBe("Alarm: the program fseventsd holds too much memory or keeps growing; restart it, or close it if you do not need it");
    for (const t of [swap, proc]) expect(t).not.toMatch(/host_|killall|sudo|pid|\d/);
  });

  it("names no item: a host alarm holds up no run, even an agent run that used no tokens", () => {
    const it = { id: "wi_1", stage: "IMPLEMENT" } as unknown as WorkItem;
    const run = { kind: "implement", status: "failed", finished_at: "2026-12-12T00:00:00.000Z", outcome: null } as unknown as Run;
    expect(alarmsFor([alert("host_swap", "host_swap"), alert("host_process_memory", "host_process_memory:node")], it, [run])).toEqual([]);
  });
});
