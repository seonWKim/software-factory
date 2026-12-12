// HostMetrics phase 1 (docs/plugins/host-metrics.md): the darwin plugin's parsers on fixture text taken from macOS,
// its commands through a fake runner, and the none plugin. The sample table: tests/store-contract.test.ts.
import { describe, expect, it } from "vitest";
import darwinPlugin from "../src/impl/host-metrics/darwin.plugin.js";
import nonePlugin from "../src/impl/host-metrics/none.plugin.js";
import {
  DarwinHostMetrics, parseCompressed, parseFreePercent, parseProcesses, parseSwap, topProcesses,
} from "../src/impl/host-metrics/darwin-host-metrics.js";
import type { CommandRunner } from "../src/shared/updater.js";

const MB = 1024 ** 2;

const SWAP = "vm.swapusage: total = 2048.00M  used = 622.94M  free = 1425.06M  (encrypted)\n";
const CHROME = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)";
/** pid, parent pid, resident KB, start time, executable. */
const PS = [
  "    1     0   20592 Fri Dec  4 08:01:02 2026     /sbin/launchd",
  "  301     1 64000000 Fri Dec  4 08:01:05 2026     /usr/sbin/fseventsd",
  ` 7001     1 1166336 Sat Dec 12 15:15:13 2026     ${CHROME}`,
  ` 7002     1  661504 Sat Dec 12 15:15:14 2026     ${CHROME}`,
  "  402     1  684032 Fri Dec  4 08:01:06 2026     /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer",
  "  880     1  592896 Sat Dec 12 09:00:00 2026     cmux",
  " 9932     1  480000 Sat Dec 12 18:00:02 2026     /usr/local/bin/node",
  "",
].join("\n");
/** A worker (9932) whose run started npm, which started two large test processes; and a node of the owner's own. */
const PS_RUN = `${PS}${[
  " 9940  9932    9000 Sat Dec 12 18:01:00 2026     /bin/zsh",
  " 9942  9941 3000000 Sat Dec 12 18:01:03 2026     node",
  " 9941  9940   90000 Sat Dec 12 18:01:02 2026     npm",
  " 9943  9942 2000000 Sat Dec 12 18:01:04 2026     /usr/bin/java",
  " 5000     1  900000 Sat Dec 12 10:00:00 2026     node",
].join("\n")}\n`;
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
  it("reads swap used and total in whole megabytes from sysctl vm.swapusage", () => {
    expect(parseSwap(SWAP)).toEqual({ used_mb: 623, total_mb: 2048 });
    expect(parseSwap("vm.swapusage: total = 4.00G  used = 0.00M  free = 4.00G")).toEqual({ used_mb: 0, total_mb: 4096 });
    expect(parseSwap("sysctl: unknown oid 'vm.swapusage'")).toBeNull();
  });

  it("reads the free memory percent from memory_pressure", () => {
    expect(parseFreePercent(PRESSURE)).toBe(70);
    expect(parseFreePercent("Pageouts: 1\n")).toBeNull();
  });

  it("reads one row per process from ps, with its start time and base name only", () => {
    const rows = parseProcesses(PS);
    expect(rows).toHaveLength(7);
    expect(rows[1]).toEqual({ pid: 301, ppid: 1, rss: 64000000 * 1024, started: "Fri Dec  4 08:01:05 2026", name: "fseventsd" });
    expect(rows.filter((r) => r.name === "Google Chrome Helper (Renderer)").map((r) => r.rss)).toEqual([1166336 * 1024, 661504 * 1024]);
    for (const r of rows) expect(r.name).not.toContain("/");
  });

  it("reads compressed memory from top's rows after its header, summed per printed name", () => {
    const c = parseCompressed(TOP);
    expect(c.get("Google Chrome He")).toBe(423 * MB);
    expect(c.get("fseventsd")).toBe(2 * 1024 * MB);
    expect(c.get("launchd")).toBe(3648 * 1024);
    expect(c.get("node")).toBe(0);
    expect(c.has("PhysMem:")).toBe(false);
  });

  it("ranks the top 5 processes by resident memory; a name's compressed memory goes to its largest process, 0 to the rest", () => {
    const top = topProcesses(parseProcesses(PS), parseCompressed(TOP), []);
    expect(top.map((p) => [p.pid, p.name, p.rss_mb, p.compressed_mb])).toEqual([
      [301, "fseventsd", 62500, 2048],
      [7001, "Google Chrome Helper (Renderer)", 1139, 423],
      [402, "WindowServer", 668, 266],
      [7002, "Google Chrome Helper (Renderer)", 646, 0],
      [880, "cmux", 579, 0],
    ]);
  });

  it("leaves out everything a worker started, at any depth, before the top 5 are picked, and keeps the worker", () => {
    const rows = parseProcesses(PS_RUN);
    const pids = (exclude: number[]) => topProcesses(rows, new Map(), exclude).map((p) => p.pid);
    expect(pids([])).toEqual([301, 9942, 9943, 7001, 5000]);
    expect(pids([9932])).toEqual([301, 7001, 5000, 402, 7002]);
    const small = rows.filter((r) => r.ppid !== 1 || r.pid === 9932);
    expect(topProcesses(small, new Map([["node", 7 * MB]]), [9932]).map((p) => [p.pid, p.compressed_mb])).toEqual([[9932, 0], [1, 0]]);
  });
});

describe("darwin host metrics: sample()", () => {
  it("runs sysctl, ps, memory_pressure and top with the fixed environment, and returns whole megabytes, names and what tells processes apart, never a command line", async () => {
    const { run, calls, envs } = fakeRunner(ALL);
    const s = await (await darwinPlugin.create({ run } as never)).sample([]);
    expect([...calls].sort()).toEqual(["memory_pressure", "ps -Ao pid=,ppid=,rss=,lstart=,comm=", "sysctl vm.swapusage", "top -l 1 -stats cmprs,command"]);
    for (const env of envs) expect(env).toEqual({ PATH: "/usr/sbin:/usr/bin:/bin", LANG: "C" });
    expect(s).toMatchObject({ swap_used_mb: 623, swap_total_mb: 2048, free_memory_percent: 70 });
    expect(s!.processes).toHaveLength(5);
    expect(s!.processes[0]).toEqual({ pid: 301, started: "Fri Dec  4 08:01:05 2026", name: "fseventsd", rss_mb: 62500, compressed_mb: 2048 });
    for (const p of s!.processes) expect(Object.keys(p).sort()).toEqual(["compressed_mb", "name", "pid", "rss_mb", "started"]);
    expect(JSON.stringify(s)).not.toContain("/");
  });

  it("leaves out what the given processes started", async () => {
    const s = await new DarwinHostMetrics(fakeRunner({ ...ALL, ps: PS_RUN }).run).sample([9932]);
    expect(s!.processes.map((p) => p.pid)).toEqual([301, 7001, 5000, 402, 7002]);
  });

  it("is null when a command fails or prints nothing readable", async () => {
    for (const broken of [{ sysctl: null }, { ps: null }, { memory_pressure: "no percentage here" }, { top: null }]) {
      expect(await new DarwinHostMetrics(fakeRunner({ ...ALL, ...broken }).run).sample([])).toBeNull();
    }
    const throwing: CommandRunner = async () => { throw new Error("spawn ENOENT"); };
    expect(await new DarwinHostMetrics(throwing).sample([])).toBeNull();
  });
});

describe("host metrics plugins", () => {
  it("building either plugin runs no command, and none samples null", async () => {
    const run: CommandRunner = async (cmd) => { throw new Error(`ran ${cmd.join(" ")} while building`); };
    const ctx = { run } as never;
    expect(await darwinPlugin.create(ctx)).toBeInstanceOf(DarwinHostMetrics);
    expect(await (await nonePlugin.create(ctx)).sample([])).toBeNull();
  });
});
