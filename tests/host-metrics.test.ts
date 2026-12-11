// HostMetrics phase 1 (docs/plugins/host-metrics.md): the darwin plugin's parsers on fixture text taken from macOS,
// its commands through a fake runner, the none plugin, and the store's one sample per 10-minute slot.
import { describe, expect, it } from "vitest";
import darwinPlugin from "../src/impl/host-metrics/darwin.plugin.js";
import nonePlugin from "../src/impl/host-metrics/none.plugin.js";
import {
  DarwinHostMetrics, METRICS_ENV, parseCompressed, parseFreePercent, parseResident, parseSwap, topProcesses,
} from "../src/impl/host-metrics/darwin-host-metrics.js";
import type { CommandRunner } from "../src/shared/updater.js";
import type { SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

const MB = 1024 ** 2;

const SWAP = "vm.swapusage: total = 2048.00M  used = 622.94M  free = 1425.06M  (encrypted)\n";
const PS = [
  " 20592 /sbin/launchd",
  "64000000 /usr/sbin/fseventsd",
  "1166336 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)",
  " 661504 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)",
  " 684032 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer",
  " 592896 cmux",
  " 480000 /usr/local/bin/node",
  "",
].join("\n");
const PRESSURE = [
  "The system has 17179869184 (1048576 pages with a page size of 16384).",
  "Pageouts: 778271 ",
  "",
  "System-wide memory free percentage: 70%",
].join("\n");
const TOP = [
  "Processes: 712 total, 3 running, 709 sleeping, 3880 threads ",
  "PhysMem: 15G used (2785M wired, 4300M compressor), 214M unused.",
  "",
  "CMPRS COMMAND         ",
  "0B    node            ",
  "323M  Google Chrome He",
  "100M+ Google Chrome He",
  "266M  WindowServer    ",
  "2G    fseventsd       ",
  "3648K launchd         ",
].join("\n");

const ok = (stdout: string) => ({ exit_code: 0, signal: null, stdout, stderr: "", timed_out: false });

function fakeRunner(outputs: Record<string, string | null>): { run: CommandRunner; calls: string[]; envs: unknown[] } {
  const calls: string[] = [];
  const envs: unknown[] = [];
  const run: CommandRunner = async (cmd, opts) => {
    calls.push(cmd.join(" "));
    envs.push(opts.env);
    const out = outputs[cmd[0]!];
    return out === null || out === undefined ? { exit_code: 1, signal: null, stdout: "", stderr: "failed", timed_out: false } : ok(out);
  };
  return { run, calls, envs };
}

const ALL = { sysctl: SWAP, ps: PS, memory_pressure: PRESSURE, top: TOP };

describe("darwin host metrics: parsers", () => {
  it("reads swap used and total in bytes from sysctl vm.swapusage", () => {
    expect(parseSwap(SWAP)).toEqual({ used: Math.round(622.94 * MB), total: 2048 * MB });
    expect(parseSwap("vm.swapusage: total = 4.00G  used = 0.00M  free = 4.00G")).toEqual({ used: 0, total: 4 * 1024 * MB });
    expect(parseSwap("sysctl: unknown oid 'vm.swapusage'")).toBeNull();
  });

  it("reads the free memory percent from memory_pressure", () => {
    expect(parseFreePercent(PRESSURE)).toBe(70);
    expect(parseFreePercent("Pageouts: 1\n")).toBeNull();
  });

  it("keeps only base names from ps, summing resident memory per name", () => {
    const resident = parseResident(PS);
    expect([...resident.keys()].sort()).toEqual(["Google Chrome Helper (Renderer)", "WindowServer", "cmux", "fseventsd", "launchd", "node"]);
    expect(resident.get("Google Chrome Helper (Renderer)")).toBe((1166336 + 661504) * 1024);
    for (const name of resident.keys()) expect(name).not.toContain("/");
  });

  it("reads compressed memory from top's rows after its header, summed per printed name", () => {
    const c = parseCompressed(TOP);
    expect(c.get("Google Chrome He")).toBe(423 * MB);
    expect(c.get("fseventsd")).toBe(2 * 1024 * MB);
    expect(c.get("launchd")).toBe(3648 * 1024);
    expect(c.get("node")).toBe(0);
    expect(c.has("PhysMem:")).toBe(false);
  });

  it("ranks the top 5 names by resident memory, matching top's cut names and giving 0 to a name top did not print", () => {
    const top = topProcesses(parseResident(PS), parseCompressed(TOP));
    expect(top.map((p) => p.name)).toEqual(["fseventsd", "Google Chrome Helper (Renderer)", "WindowServer", "cmux", "node"]);
    expect(top[1]!.compressed_bytes).toBe(423 * MB);
    expect(top.find((p) => p.name === "cmux")!.compressed_bytes).toBe(0);
  });
});

describe("darwin host metrics: sample()", () => {
  it("runs sysctl, ps, memory_pressure and top with the fixed environment, and returns names only, never a command line", async () => {
    const { run, calls, envs } = fakeRunner(ALL);
    const s = await new DarwinHostMetrics(run).sample();
    expect([...calls].sort()).toEqual(["memory_pressure", "ps -Ao rss=,comm=", "sysctl vm.swapusage", "top -l 1 -stats cmprs,command"]);
    for (const env of envs) expect(env).toEqual({ PATH: "/usr/sbin:/usr/bin:/bin", LANG: "C" });
    expect(METRICS_ENV).not.toHaveProperty("HOME");
    expect(s).toMatchObject({ swap_used_bytes: Math.round(622.94 * MB), swap_total_bytes: 2048 * MB, free_memory_percent: 70 });
    expect(s!.top_processes).toHaveLength(5);
    expect(s!.top_processes[0]).toEqual({ name: "fseventsd", resident_bytes: 64000000 * 1024, compressed_bytes: 2 * 1024 * MB });
    expect(JSON.stringify(s)).not.toContain("/");
  });

  it("is null when a command fails or prints nothing readable", async () => {
    for (const broken of [{ sysctl: null }, { ps: null }, { memory_pressure: "no percentage here" }, { top: null }]) {
      expect(await new DarwinHostMetrics(fakeRunner({ ...ALL, ...broken }).run).sample()).toBeNull();
    }
    const throwing: CommandRunner = async () => { throw new Error("spawn ENOENT"); };
    expect(await new DarwinHostMetrics(throwing).sample()).toBeNull();
  });
});

describe("host metrics plugins", () => {
  it("building either plugin runs no command, and none samples null", async () => {
    const run: CommandRunner = async (cmd) => { throw new Error(`ran ${cmd.join(" ")} while building`); };
    const ctx = { run } as never;
    expect(await darwinPlugin.create(ctx)).toBeInstanceOf(DarwinHostMetrics);
    expect(await (await nonePlugin.create(ctx)).sample()).toBeNull();
  });
});

describe("host samples in the store", () => {
  const sample = (used: number) => ({ swap_used_bytes: used, swap_total_bytes: 100, free_memory_percent: 40, top_processes: [{ name: "fseventsd", resident_bytes: 5, compressed_bytes: 1 }] });
  const rows = (db: SqlDriver) => db.all("SELECT slot_at, sampled_at, swap_used_bytes, top_processes FROM controller_host_samples ORDER BY slot_at");

  it("keeps one sample per 10-minute slot: the first one written", async () => {
    const { store, clock } = await newStore();
    const db = (store as unknown as { db: SqlDriver }).db;
    clock.set("2026-12-11T10:03:00.000Z");
    expect(await store.writeHostSample(sample(1))).toBe(true);
    clock.set("2026-12-11T10:09:59.000Z");
    expect(await store.writeHostSample(sample(2))).toBe(false);
    clock.set("2026-12-11T10:10:00.000Z");
    expect(await store.writeHostSample(sample(3))).toBe(true);
    expect(await rows(db)).toEqual([
      { slot_at: "2026-12-11T10:00:00.000Z", sampled_at: "2026-12-11T10:03:00.000Z", swap_used_bytes: 1, top_processes: JSON.stringify(sample(1).top_processes) },
      { slot_at: "2026-12-11T10:10:00.000Z", sampled_at: "2026-12-11T10:10:00.000Z", swap_used_bytes: 3, top_processes: JSON.stringify(sample(3).top_processes) },
    ]);
    await store.close();
  });

  it("prunes the samples whose slot started before the given age, and keeps the rest", async () => {
    const { store, clock } = await newStore();
    const db = (store as unknown as { db: SqlDriver }).db;
    clock.set("2026-11-30T23:55:00.000Z");
    await store.writeHostSample(sample(1));
    clock.set("2026-12-01T00:00:00.000Z");
    await store.writeHostSample(sample(2));
    clock.set("2026-12-08T00:00:00.000Z");
    expect(await store.pruneHostSamples(7 * 24 * 3600_000)).toBe(1);
    // Exactly 7 days old is kept: only a slot that started before the cut goes.
    expect((await rows(db)).map((r) => r.swap_used_bytes)).toEqual([2]);
    await store.close();
  });
});
