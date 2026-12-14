// Outbound as its own loop in the dev child and the in-place run (design 05-restarts, outbound restarts): a crash
// restarts only outbound, with a backoff that doubles per crash in a row and is capped; a drain stops the controller at
// once, lets the worker finish, then flushes outbound before the ack; the state reaches the status file.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoneUpdater } from "../src/impl/updater/none.js";
import { ROLE_MESSAGE, type RoleStates } from "../src/shared/updater.js";
import type { Tick } from "../src/shared/ticks/tick-generator.js";
import { OUTBOUND_BACKOFF_MAX_MS, OUTBOUND_BACKOFF_MS, processChannel, runDevChild, runRoles, supervise } from "../src/supervisor.js";
import { recordingLog, waitFor } from "./helpers/fakes/config.js";
import { tempDir } from "./helpers/temp-dir.js";

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const untilAborted = (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
/** A loop that runs until its signal aborts, then records its name. */
const loop = (name: string, stopped: string[]) => ({ run: (signal: AbortSignal) => untilAborted(signal).then(() => void stopped.push(name)) });

describe("outbound loop: crash restart", () => {
  it("restarts after a backoff that doubles per crash in a row, capped, logging each crash; the controller and worker keep running", async () => {
    const clock = new FakeClock();
    const log = recordingLog();
    const stop = new AbortController();
    let starts = 0;
    const outbound = {
      run: async () => {
        starts++;
        throw new Error(`boom ${starts}`);
      },
      drain: async () => 0,
    };
    const stopped: string[] = [];
    const reports: string[] = [];
    const done = runRoles({ controller: { ...loop("controller", stopped), outbound }, worker: loop("worker", stopped), clock }, stop.signal, {
      log, report: (r) => reports.push(r.outbound),
    });
    const waits: number[] = [];
    for (let crash = 1; crash <= 8; crash++) {
      await waitFor(() => starts === crash, `start ${crash}`);
      await settle();
      const backoff = Math.min(OUTBOUND_BACKOFF_MS * 2 ** (crash - 1), OUTBOUND_BACKOFF_MAX_MS);
      clock.advance(backoff - 1);
      await settle();
      expect(starts).toBe(crash); // not before the backoff
      clock.advance(1);
      waits.push(backoff);
    }
    await waitFor(() => starts === 9, "ninth start");
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    const crashes = log.lines.filter((l) => l.level === "error" && l.msg.startsWith("outbound loop crashed"));
    expect(crashes.map((l) => l.fields?.backoff_ms)).toEqual([...waits, 60000]);
    expect(crashes[0]!.fields).toMatchObject({ crashes: 1, error: "boom 1" });
    expect(reports.slice(0, 4)).toEqual(["running", "restarting", "running", "restarting"]);
    expect(stopped).toEqual([]); // the controller and the worker never stopped

    stop.abort();
    await done;
    expect(stopped.sort()).toEqual(["controller", "worker"]);
  });

  it("a loop that ran as long as the cap before it crashed starts the count again", async () => {
    const clock = new FakeClock();
    const log = recordingLog();
    const stop = new AbortController();
    let starts = 0;
    const outbound = {
      run: async (signal: AbortSignal) => {
        starts++;
        if (starts === 3) await clock.sleep(OUTBOUND_BACKOFF_MAX_MS, signal);
        throw new Error("boom");
      },
      drain: async () => 0,
    };
    const done = runRoles({ controller: { ...loop("controller", []), outbound }, worker: loop("worker", []), clock }, stop.signal, { log });
    await waitFor(() => log.lines.length === 1, "first crash");
    await settle();
    clock.advance(1000);
    await waitFor(() => log.lines.length === 2, "second crash");
    await settle();
    clock.advance(2000);
    await waitFor(() => starts === 3, "third start");
    await settle();
    clock.advance(OUTBOUND_BACKOFF_MAX_MS); // the third run lasts the cap, then crashes
    await waitFor(() => log.lines.length === 3, "third crash");
    expect(log.lines.map((l) => l.fields?.crashes)).toEqual([1, 2, 1]);
    stop.abort();
    await done;
  });

  it("while outbound is down the controller keeps deciding; its intents wait in the store and go out once outbound runs again", async () => {
    const clock = new FakeClock();
    const stop = new AbortController();
    const store = { announced: [] as string[], sent: [] as string[] };
    let decided = 0;
    const controller = {
      run: async (signal: AbortSignal) => {
        while (!signal.aborted) {
          await clock.sleep(200, signal).catch(() => undefined);
          if (!signal.aborted) store.announced.push(`intent ${++decided}`);
        }
      },
    };
    let starts = 0;
    const outbound = {
      run: async (signal: AbortSignal) => {
        if (++starts === 1) throw new Error("outbound down");
        while (!signal.aborted) {
          store.sent.push(...store.announced.splice(0));
          await clock.sleep(200, signal).catch(() => undefined);
        }
      },
      drain: async () => 0,
    };
    const reports: RoleStates[] = [];
    const done = runRoles({ controller: { ...controller, outbound }, worker: loop("worker", []), clock }, stop.signal, { report: (r) => reports.push(r) });
    await waitFor(() => starts === 1, "first start");
    for (let i = 1; i <= 4; i++) {
      await settle();
      clock.advance(200);
      await waitFor(() => decided === i, `decision ${i}`);
    }
    expect(reports.at(-1)).toEqual({ outbound: "restarting" });
    expect(store.sent).toEqual([]);
    expect(store.announced).toEqual(["intent 1", "intent 2", "intent 3", "intent 4"]);

    await settle();
    clock.advance(OUTBOUND_BACKOFF_MS - 800); // the first crash's backoff is over
    await waitFor(() => starts === 2, "restart");
    await waitFor(() => store.sent.length >= 4, "intents sent");
    expect(store.sent.slice(0, 4)).toEqual(["intent 1", "intent 2", "intent 3", "intent 4"]);
    expect(reports.at(-1)).toEqual({ outbound: "running" });
    stop.abort();
    await done;
  });
});

describe("outbound loop: drain order in the dev child", () => {
  it("stops the controller at once, lets the worker finish its run, then stops and flushes outbound before the ack", async () => {
    const events: string[] = [];
    let release!: () => void;
    const finished = new Promise<void>((r) => (release = r));
    const worker = {
      run: async (signal: AbortSignal, handOver?: AbortSignal) => {
        await untilAborted(signal);
        expect(handOver?.aborted).toBe(true);
        await finished;
        events.push("worker finished");
      },
    };
    const controller = { run: (signal: AbortSignal) => untilAborted(signal).then(() => void events.push("controller stopped")) };
    const ticks: Tick[] = [];
    let pending = 2;
    const outbound = {
      run: (signal: AbortSignal) => untilAborted(signal).then(() => void events.push("outbound stopped")),
      drain: async (t: Tick) => (ticks.push(t), events.push("flush"), pending > 0 ? pending-- : 0),
    };
    let onDrain = () => {};
    const channel = { onDrain: (cb: () => void) => void (onDrain = cb), acknowledge: async () => void events.push("ack") };
    const child = runDevChild({ controller: { ...controller, outbound }, worker, clock: new FakeClock() }, channel, new AbortController().signal);
    await settle();

    onDrain();
    await settle();
    expect(events).toEqual(["controller stopped"]); // outbound still runs while the worker finishes

    release();
    expect(await child).toBe("drained");
    expect(events).toEqual(["controller stopped", "worker finished", "outbound stopped", "flush", "flush", "flush", "ack"]);
    expect(ticks[0]!.schedule).toBe("outbound-flush");
  });

  it("the hard stop stops outbound at once with no flush and no ack", async () => {
    const events: string[] = [];
    const outbound = { run: (signal: AbortSignal) => untilAborted(signal).then(() => void events.push("outbound stopped")), drain: async () => (events.push("flush"), 0) };
    const stop = new AbortController();
    const channel = { onDrain: () => {}, acknowledge: async () => void events.push("ack") };
    const child = runDevChild({ controller: { ...loop("controller", []), outbound }, worker: loop("worker", []) }, channel, stop.signal);
    stop.abort();
    expect(await child).toBe("stopped");
    expect(events).toEqual(["outbound stopped"]);
  });

  it("the child's channel sends outbound's state to the supervisor over IPC", () => {
    const sent: unknown[] = [];
    const proc = Object.assign(new EventEmitter(), { connected: true, send: (m: unknown) => (sent.push(m), true) });
    processChannel(proc as unknown as NodeJS.Process).roles!({ outbound: "restarting" });
    expect(sent).toEqual([{ type: ROLE_MESSAGE, roles: { outbound: "restarting" } }]);
  });
});

describe("outbound loop: the in-place run (none updater)", () => {
  it("runs the controller, the worker and outbound as three loops, and writes outbound's state as the status file's role field", async () => {
    const statusFile = join(tempDir("sf-inplace-roles-"), "supervisor.json");
    const clock = new FakeClock();
    const updater = new NoneUpdater({
      repoPath: tmpdir(), run: async () => ({ exit_code: 0, signal: null, stdout: "c9\n", stderr: "", timed_out: false }),
      env: {}, clock, log: recordingLog(), statusFile,
    });
    const read = () => JSON.parse(readFileSync(statusFile, "utf8")) as { state: string; roles?: RoleStates };
    const started: string[] = [];
    const stopped: string[] = [];
    const tracked = (name: string) => ({ run: (signal: AbortSignal) => (started.push(name), untilAborted(signal).then(() => void stopped.push(name))) });
    let outboundStarts = 0;
    const outbound = {
      run: async (signal: AbortSignal) => {
        started.push("outbound");
        if (++outboundStarts === 1) throw new Error("boom");
        await untilAborted(signal);
        stopped.push("outbound");
      },
      drain: async () => 0,
    };
    const signals = new EventEmitter();
    const code = supervise({
      updater, clock, pollMs: 60_000, log: recordingLog(), signals,
      inPlace: (signal, roles) => runRoles({ controller: { ...tracked("controller"), outbound }, worker: tracked("worker"), clock }, signal, { report: roles }),
    });
    await waitFor(() => { try { return read().roles?.outbound === "restarting"; } catch { return false; } }, "restarting written");
    expect(read().state).toBe("running");
    await settle();
    clock.advance(OUTBOUND_BACKOFF_MS);
    await waitFor(() => read().roles?.outbound === "running", "running written");
    expect(started.sort()).toEqual(["controller", "outbound", "outbound", "worker"]);

    signals.emit("SIGTERM");
    expect(await code).toBe(0);
    expect(stopped.sort()).toEqual(["controller", "outbound", "worker"]);
    expect(read()).toMatchObject({ state: "stopped" });
    expect(read().roles).toBeUndefined();
  });
});
