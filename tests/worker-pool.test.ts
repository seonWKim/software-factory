import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_INDEX_BASE_ENV } from "../src/shared/updater.js";
import { build } from "../src/compose.js";
import { loadConfig } from "../src/load-config.js";
import { maxWorkers, workerCount } from "../src/core/settings.js";
import { workerIndexBase } from "../src/config-values.js";
import { CODE_VERSION_ENV } from "../src/shared/updater.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { Logger } from "../src/shared/log.js";
import { LiveSettings, baseFromConfig } from "../src/core/settings.js";
import { type RunKind, type Timestamp, type WorkItem, usageTokens } from "../src/shared/types.js";
import { CountedKeepAwake, WorkerPool } from "../src/worker/index.js";
import { BusClaim } from "../src/worker/claim.js";
import { testWorkerShare } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { AgentRunResult } from "../src/shared/agent-runner.js";
import type { KeepAwake } from "../src/shared/keep-awake.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/shared/sandbox.js";
import { runDevChild } from "../src/supervisor.js";
import { claimRequested, request } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, recordingLog, silent, triageSpec, waitFor, fakeRepoLookup } from "./helpers/fakes/config.js";
import { tempDir } from "./helpers/temp-dir.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Writes hold/release into a shared list, so the order against runs is visible. */
class RecordingAwake implements KeepAwake {
  constructor(private readonly events: string[]) {}
  async hold(): Promise<void> {
    this.events.push("hold");
  }
  async release(): Promise<void> {
    this.events.push("release");
  }
}

/** A gate per triage run, opened by the test; each run records "start:<n>" and "end:<n>". */
function gatedRunner(events: string[]) {
  const gates: (() => void)[] = [];
  let started = 0;
  const runner = new FakeRunner({
    triage: async () => {
      const n = started++;
      events.push(`start:${n}`);
      await new Promise<void>((r) => (gates[n] = r));
      events.push(`end:${n}`);
      return { output: triageSpec };
    },
  });
  return { runner, gates, started: () => started };
}

async function setup(opts: { workers: number; maxWorkers?: number; queued: number; awake?: (events: string[]) => KeepAwake; log?: Logger; indexBase?: number }) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  for (let i = 1; i <= opts.queued; i++) {
    const { item } = await store.createWorkItem(issue(i), system, { enqueue: { kind: "triage", idempotency_key: `t${i}` } });
    await request(store, clock, (await store.listRuns(item.id))[0]!);
  }
  const events: string[] = [];
  const { runner, gates, started } = gatedRunner(events);
  const claims = vi.spyOn(BusClaim.prototype, "claim"); // every loop tick that claims asks its bus claim first
  const completeRun = vi.spyOn(store, "completeRun");
  const cfg: FactoryConfig = { ...config, workers: opts.workers, ...(opts.maxWorkers !== undefined ? { max_workers: opts.maxWorkers } : {}) };
  const pool = new WorkerPool({
    id_prefix: "host:42", store, sandbox: new FakeSandbox(), runner, broker: new FakeBroker(), storage: new MemoryStorage(),
    clock, config: cfg, prompts, log: opts.log ?? silent, scanner: cleanScanner, toolEnv: {},
    awake: opts.awake ? opts.awake(events) : new NoKeepAwake(),
    ...(opts.indexBase !== undefined ? { index_base: opts.indexBase } : {}),
  });
  const running = async () => store.listRunsByStatus(["running"], 100);
  return { store, pool, runner, gates, started, events, running, claims, completeRun, clock };
}

describe("workers config", () => {
  it("absent means 1; an integer of 0 or more is kept", () => {
    expect(workerCount(undefined)).toBe(1);
    expect(workerCount(0)).toBe(0);
    expect(workerCount(1)).toBe(1);
    expect(workerCount(3)).toBe(3);
  });

  it("any other value stops startup with a clear error", () => {
    for (const bad of [-1, 1.5, "2", null, Number.NaN, Infinity, [2]]) {
      expect(() => workerCount(bad)).toThrow("workers must be an integer of 0 or more");
    }
  });

  /** A config dir like the checked-in one, on SQLite, without its max_workers (so slots = workers), with `over` merged in. */
  function root(over: Record<string, unknown>): string {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempDir("sf-pool-");
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    const plugins = { ...(real.plugins as object), awake: "none" };
    const file = { ...real, max_workers: undefined, store: { type: "sqlite" }, plugins, state_dir: "state", worktrees_dir: "wt", ...over };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify(file));
    writeFileSync(join(dir, "secrets.env"), "GITHUB_TOKEN=gh\n");
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets.env"));
    return dir;
  }

  it("max_workers: absent means workers; an integer of at least workers is kept; anything else stops startup", () => {
    expect(maxWorkers(3, undefined)).toBe(3);
    expect(maxWorkers(3, 3)).toBe(3);
    expect(maxWorkers(1, 8)).toBe(8);
    for (const bad of [2, 0, 1.5, "8", null, [8]]) {
      expect(() => maxWorkers(3, bad)).toThrow("max_workers must be an integer of at least workers (3)");
    }
  });

  it("loadConfig carries max_workers (absent: workers); build() makes that many slots, `workers` of them claiming", async () => {
    expect((await loadConfig(root({ workers: 2, max_workers: undefined }))).config.max_workers).toBe(2);
    await expect(loadConfig(root({ workers: 3, max_workers: 2 }))).rejects.toThrow("max_workers must be an integer of at least workers (3)");
    const built = await build(await loadConfig(root({ workers: 1, max_workers: 4 })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(built.worker.workers).toHaveLength(4);
      expect(built.worker.size()).toBe(1);
    } finally {
      await built.close();
    }
  });

  it("loadConfig carries workers into FactoryConfig (absent: 1) and refuses a bad value", async () => {
    // undefined drops the key, whatever the real config sets.
    expect((await loadConfig(root({ workers: undefined }))).config.workers).toBe(1);
    expect((await loadConfig(root({ workers: 3 }))).config.workers).toBe(3);
    expect((await loadConfig(root({ workers: 0, max_workers: 2 }))).config.workers).toBe(0);
    await expect(loadConfig(root({ workers: -1 }))).rejects.toThrow("workers must be an integer of 0 or more");
  });

  it("build() numbers its workers from SF_WORKER_INDEX_BASE (set by the supervisor; unset: 0)", async () => {
    vi.stubEnv(WORKER_INDEX_BASE_ENV, "6");
    const built = await build(await loadConfig(root({ workers: 3 })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(built.worker.workers.map((w) => w.id)).toEqual([6, 7, 8].map((n) => `${hostname()}:${process.pid}:${n}`));
    } finally {
      await built.close();
    }
  });

  it("build() hands its workers the revision in SF_CODE_VERSION (set by the supervisor), and none when it is unset", async () => {
    vi.stubEnv(CODE_VERSION_ENV, " 3590fae ");
    const built = await build(await loadConfig(root({ workers: 2 })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(built.worker.workers.map((w) => w.d.code_version)).toEqual(["3590fae", "3590fae"]);
    } finally {
      await built.close();
    }
    vi.stubEnv(CODE_VERSION_ENV, "");
    const dev = await build(await loadConfig(root({ workers: 1 })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(dev.worker.workers[0]!.d.code_version).toBeUndefined();
    } finally {
      await dev.close();
    }
  });

  it("SF_WORKER_INDEX_BASE: a non-negative integer is used; unset, empty or anything else is 0", () => {
    expect(workerIndexBase(undefined)).toBe(0);
    expect(workerIndexBase("")).toBe(0);
    expect(workerIndexBase("3")).toBe(3);
    expect(workerIndexBase(" 12 ")).toBe(12);
    for (const bad of ["-1", "1.5", "x", "2e3"]) expect(workerIndexBase(bad)).toBe(0);
  });

  it("build() starts `workers` workers in one pool, each with id <host>:<pid>:<n>", async () => {
    const built = await build(await loadConfig(root({ workers: 3 })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(built.worker).toBeInstanceOf(WorkerPool);
      const ids = built.worker.workers.map((w) => w.id);
      expect(ids).toEqual([0, 1, 2].map((n) => `${hostname()}:${process.pid}:${n}`));
    } finally {
      await built.close();
    }
  });
});

/** The worker id of a bus claim (its constructor's `id`). */
const claimerId = (c: unknown) => (c as { o: { id: string } }).o.id;

/** Requests the first run of the item `created` returned, as the run scheduler would. */
const requestFirst = async (s: Awaited<ReturnType<typeof setup>>, created: { item: WorkItem }) =>
  request(s.store, s.clock, (await s.store.listRuns(created.item.id))[0]!);

/** The kinds of the runs the pool's bus claims by `worker_id` leased, in order. */
async function claimedBy(s: Awaited<ReturnType<typeof setup>>, worker_id: string): Promise<string[]> {
  const out: string[] = [];
  for (const [i, c] of s.claims.mock.contexts.entries()) {
    const run = await s.claims.mock.results[i]!.value;
    if (claimerId(c) === worker_id && run) out.push(run.kind);
  }
  return out;
}

describe("worker pool", () => {
  it("workers: 3 runs three runs at once, each claimed by a different worker", async () => {
    const s = await setup({ workers: 3, queued: 4 });
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 3, "three runs in flight");
    const running = await s.running();
    expect(running).toHaveLength(3);
    expect(new Set(running.map((r) => r.lease!.owner))).toEqual(new Set(["host:42:0", "host:42:1", "host:42:2"]));
    expect(s.started()).toBe(3);

    stop.abort();
    s.gates.forEach((g) => g());
    await loops;
  });

  it("workers: 1 runs one run at a time", async () => {
    const s = await setup({ workers: 1, queued: 2 });
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 1, "a run in flight");
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(s.started()).toBe(1);
    expect(await s.running()).toHaveLength(1);
    stop.abort();
    s.gates[0]!();
    await loops;
  });

  it("with every slot on an implement run, the first loop above `workers` claims a merge check, never a triage", async () => {
    const s = await setup({ workers: 1, maxWorkers: 3, queued: 2 });
    // Slot 0 holds an implement run (a 30-minute build): running in the store, held by its loop.
    const { item: build } = await s.store.createWorkItem(issue(100), system, { enqueue: { kind: "implement", idempotency_key: "100:implement" } });
    expect((await claimRequested(s.store, s.clock, (await s.store.listRuns(build.id))[0]!, "host:42:0", ["implement"], 3_600_000))?.kind).toBe("implement");
    s.pool.workers[0]!.holding = "implement";
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.claims.mock.contexts.some((c) => claimerId(c) === "host:42:1"), "a claim from the loop above `workers`");
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    // The two queued triage runs stay queued: the slot beyond takes a merge check only.
    expect(s.started()).toBe(0);
    expect(await s.store.listRunsByStatus(["queued"], 10)).toHaveLength(2);
    await requestFirst(s, await s.store.createWorkItem(issue(101), system, { enqueue: { kind: "merge-check", idempotency_key: "101:merge-check" } }));
    s.clock.advance(config.tick_ms); // the loops' next tick
    // Slot 0's loop is idle in this test (its implement run was claimed by hand), so either loop may take it.
    await waitFor(async () => [...await claimedBy(s, "host:42:0"), ...await claimedBy(s, "host:42:1")].includes("merge-check"), "a merge check in the slot beyond");
    expect(await s.store.listRunsByStatus(["queued"], 10)).toHaveLength(2);
    // The first claim is this test's own.
    // Every claim passes the live cap only: the store counts every process's running runs, not a list of owners.
    expect(s.claims.mock.calls.slice(1).every(([input]) => input.workers === 1)).toBe(true);
    // The loop after the first one above `workers` never runs.
    expect(s.claims.mock.contexts.slice(1).map(claimerId)).not.toContain("host:42:2");
    stop.abort();
    s.gates.forEach((g) => g());
    await loops;
  });

  it("while a slot holds a triage run, the loop above `workers` claims too: a merge check does not wait for the triage", async () => {
    const s = await setup({ workers: 1, maxWorkers: 3, queued: 2 });
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 1, "a triage run in flight");
    await requestFirst(s, await s.store.createWorkItem(issue(101), system, { enqueue: { kind: "merge-check", idempotency_key: "101:merge-check" } }));
    s.clock.advance(config.tick_ms); // the loops' next tick
    await waitFor(async () => (await claimedBy(s, "host:42:1")).includes("merge-check"), "a merge check in the slot beyond");
    // The second triage run is not started beside the first: it waits for slot 0.
    expect(s.started()).toBe(1);
    expect(await claimedBy(s, "host:42:1")).not.toContain("triage");
    stop.abort();
    s.gates.forEach((g) => g());
    await loops;
  });

  it("KeepAwake is held while any run is in progress and released only after the last run finishes", async () => {
    const s = await setup({ workers: 3, queued: 3, awake: (e) => new RecordingAwake(e) });
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 3, "three runs in flight");
    expect(s.events.filter((e) => e === "hold")).toHaveLength(1);
    expect(s.events[0]).toBe("hold");

    s.gates[1]!();
    await waitFor(async () => (await s.running()).length === 2, "one run done");
    s.gates[0]!();
    await waitFor(async () => (await s.running()).length === 1, "two runs done");
    expect(s.events).not.toContain("release");

    s.gates[2]!();
    await waitFor(() => s.events.includes("release"), "release");
    stop.abort();
    await loops;
    expect(s.events.filter((e) => e === "hold")).toHaveLength(1);
    expect(s.events.filter((e) => e === "release")).toHaveLength(1);
    // Released after the last run ended.
    expect(s.events.indexOf("release")).toBeGreaterThan(s.events.indexOf("end:2"));
  });

  it("drain lets every in-flight run finish, claims nothing after it, and acknowledges only after all finish", async () => {
    const s = await setup({ workers: 3, queued: 5 });
    let onDrain: () => void = () => {};
    const channel = {
      onDrain: (cb: () => void) => void (onDrain = cb),
      acknowledge: async () => void s.events.push("ack"),
    };
    const controller = { run: async (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener("abort", () => r())), tickRuns: async () => {} };
    const stop = new AbortController();
    const child = runDevChild({ controller, worker: s.pool }, channel, stop.signal);
    await waitFor(() => s.started() === 3, "three runs in flight");
    const atDrain = s.claims.mock.calls.length;

    onDrain();
    s.gates[0]!();
    await waitFor(() => s.completeRun.mock.calls.length === 1, "first run completes");
    expect(s.events).not.toContain("ack");
    s.gates[2]!();
    await waitFor(() => s.completeRun.mock.calls.length === 2, "second run completes");
    expect(s.events).not.toContain("ack");
    s.gates[1]!();

    expect(await child).toBe("drained");
    expect(s.completeRun).toHaveBeenCalledTimes(3);
    for (const r of s.completeRun.mock.results) expect(await r.value).toMatchObject({ ok: true });
    expect(s.claims.mock.calls.length).toBe(atDrain);
    expect(s.started()).toBe(3);
    expect(s.events.at(-1)).toBe("ack");
    expect(s.events.filter((e) => e === "ack")).toHaveLength(1);
    expect(await s.store.listRunsByStatus(["queued"], 10)).toHaveLength(2);
  });

  it("drain hands the running implement run over at once and still waits for the triage run (design 05-restart-pauses, 2026-12-05)", async () => {
    const s = await setup({ workers: 2, queued: 1 });
    const created = await s.store.createWorkItem(issue(9), system, { enqueue: { kind: "implement", idempotency_key: "i9" } });
    const { item } = created;
    await requestFirst(s, created);
    let implementStarted = false;
    s.runner.script.implement = (spec) => {
      implementStarted = true;
      return new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true }));
    };
    let onDrain: () => void = () => {};
    const channel = { onDrain: (cb: () => void) => void (onDrain = cb), acknowledge: async () => void s.events.push("ack") };
    const controller = { run: async (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener("abort", () => r())), tickRuns: async () => {} };
    const child = runDevChild({ controller, worker: s.pool }, channel, new AbortController().signal);
    await waitFor(() => s.started() === 1 && implementStarted, "a triage and an implement run in flight");

    onDrain();
    await waitFor(async () => (await s.store.listRuns(item.id))[0]!.status === "queued", "the implement run handed over");
    expect((await s.store.listRuns(item.id))[0]).toMatchObject({ paused_by: "system:drain", outcome: null });
    expect(s.events).not.toContain("ack");
    s.gates[0]!();
    expect(await child).toBe("drained");
    expect(s.completeRun).toHaveBeenCalledTimes(1);
    expect(s.events.at(-1)).toBe("ack");
  });

  it("run start and run done log lines include the worker id", async () => {
    const log = recordingLog();
    const s = await setup({ workers: 2, queued: 1, log });
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 1, "a run in flight");
    s.gates[0]!();
    await waitFor(() => log.lines.some((l) => l.msg === "run done"), "run done");
    stop.abort();
    await loops;
    const owner = (await s.store.listRunsByStatus(["succeeded"], 1))[0]!;
    const start = log.lines.find((l) => l.msg === "run start")!;
    const done = log.lines.find((l) => l.msg === "run done")!;
    expect(start.fields?.worker_id).toMatch(/^host:42:[01]$/);
    expect(done.fields?.worker_id).toBe(start.fields?.worker_id);
    expect(owner.id).toBe(start.fields?.run_id);
  });
  it("run done carries error_code, failure, tokens and duration_ms, and never the outcome's detail", async () => {
    const log = recordingLog();
    const s = await setup({ workers: 1, queued: 2, log });
    let n = 0;
    s.runner.script.triage = async () => {
      // The run takes 1500 ms on the fake clock; the first returns output that fails validation.
      s.clock.advance(1_500);
      return n++ === 0 ? { output: { not: "a spec" } } : { output: triageSpec };
    };
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => log.lines.filter((l) => l.msg === "run done").length === 2, "two runs done");
    stop.abort();
    await loops;
    const done = log.lines.filter((l) => l.msg === "run done");
    const keys = ["error_code", "failure", "tokens", "duration_ms"];
    for (const line of done) {
      const run = (await s.store.getRun(line.fields!.run_id as never))!;
      const outcome = run.outcome!;
      expect(typeof line.fields?.duration_ms).toBe("number");
      expect(line.fields?.duration_ms).toBeGreaterThanOrEqual(1_500);
      if (outcome.status === "failed") {
        expect(line.fields?.error_code).toBe(outcome.error_code);
        expect(line.fields?.error_code).toBe("invalid_output");
        expect(line.fields?.failure).toBe("task");
        expect(line.fields?.tokens).toBe(usageTokens(outcome.usage!));
        expect(line.fields?.tokens).toBe(15);
        // Only codes and numbers: the detail text is nowhere in the line.
        expect(outcome.detail.length).toBeGreaterThan(0);
        expect(JSON.stringify(line.fields)).not.toContain(outcome.detail);
      } else {
        expect(line.fields?.error_code).toBeNull();
        expect(line.fields?.failure).toBeNull();
        expect(line.fields?.tokens).toBe((outcome.data as { tokens: number }).tokens);
        expect(line.fields?.tokens).toBe(15);
      }
      for (const k of keys) expect(["string", "number", "object"]).toContain(typeof line.fields?.[k]);
    }
    expect(done.map((l) => l.fields?.status).sort()).toEqual(["failed", "succeeded"]);
  });

  it("lease lost before completion carries the same fields, with the tokens used so far", async () => {
    const log = recordingLog();
    const s = await setup({ workers: 1, queued: 1, log });
    s.completeRun.mockResolvedValueOnce({ ok: false, reason: "lease_lost" });
    s.runner.script.triage = async () => {
      s.clock.advance(700);
      return { output: { not: "a spec" } };
    };
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    const msg = "lease lost before completion; outcome dropped";
    await waitFor(() => log.lines.some((l) => l.msg === msg), "lease lost line");
    stop.abort();
    await loops;
    const line = log.lines.find((l) => l.msg === msg)!;
    expect(line.fields).toMatchObject({ error_code: "invalid_output", failure: "task", tokens: 15 });
    expect(line.fields?.duration_ms).toBeGreaterThanOrEqual(700);
    expect(line.fields?.status).toBeUndefined();
    expect(log.lines.some((l) => l.msg === "run done")).toBe(false);
  });
});

describe("worker pool: the worker slots line", () => {
  /** A pool of `max` slots whose live `workers` comes from the store's settings overrides. */
  async function livePool(max: number) {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const log = recordingLog();
    const cfg: FactoryConfig = { ...config, workers: max };
    const settings = new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store, log: silent });
    const pool = new WorkerPool({
      id_prefix: "host:42", store, sandbox: new FakeSandbox(), runner: new FakeRunner({}), broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config: cfg, prompts, log, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(), settings,
    });
    const slotLines = () => log.lines.filter((l) => l.msg === "worker slots").map((l) => l.fields);
    const set = (v: number) => store.setSettingOverride({ key: "workers", project: "", value: String(v), actor: "local:test" });
    /** One pool tick: the next sleep ends, then the pool's loop gets to run. */
    const tick = async () => {
      clock.advance(cfg.tick_ms);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    return { pool, store, clock, log, slotLines, set, tick, cfg };
  }

  it("start: one line with pid, the live count, from null and reason start", async () => {
    const p = await livePool(3);
    const stop = new AbortController();
    const loops = p.pool.run(stop.signal);
    await waitFor(() => p.slotLines().length === 1, "start line");
    expect(p.slotLines()).toEqual([{ pid: 42, slots: 3, from: null, reason: "start" }]);
    stop.abort();
    await loops;
  });

  it("settings change: one line on the next tick with the new and old count, even when three slots stop", async () => {
    const p = await livePool(4);
    const stop = new AbortController();
    const loops = p.pool.run(stop.signal);
    await waitFor(() => p.slotLines().length === 1, "start line");
    await p.set(1);
    await p.tick();
    await waitFor(() => p.slotLines().length === 2, "settings change line");
    expect(p.slotLines()[1]).toEqual({ pid: 42, slots: 1, from: 4, reason: "settings change" });
    await p.set(3);
    await p.tick();
    await waitFor(() => p.slotLines().length === 3, "second settings change line");
    expect(p.slotLines()[2]).toEqual({ pid: 42, slots: 3, from: 1, reason: "settings change" });
    expect(p.log.lines.some((l) => l.msg.includes("workers lowered"))).toBe(false);
    stop.abort();
    await loops;
  });

  it("a tick where the live count is unchanged logs no line", async () => {
    const p = await livePool(2);
    const stop = new AbortController();
    const loops = p.pool.run(stop.signal);
    await waitFor(() => p.slotLines().length === 1, "start line");
    for (let i = 0; i < 5; i++) await p.tick();
    expect(p.slotLines()).toHaveLength(1);
    stop.abort();
    await loops;
  });

  it("drain: one line with slots 0, from the last count, reason drain", async () => {
    const p = await livePool(2);
    const stop = new AbortController();
    const loops = p.pool.run(stop.signal);
    await waitFor(() => p.slotLines().length === 1, "start line");
    stop.abort();
    await loops;
    expect(p.slotLines()).toEqual([
      { pid: 42, slots: 2, from: null, reason: "start" },
      { pid: 42, slots: 0, from: 2, reason: "drain" },
    ]);
  });
});

describe("worker pool: index base", () => {
  it("numbers its workers from the base, so every index falls inside the child's block", async () => {
    const s = await setup({ workers: 3, queued: 3, indexBase: 3 });
    expect(s.pool.workers.map((w) => w.id)).toEqual(["host:42:3", "host:42:4", "host:42:5"]);
    const stop = new AbortController();
    const loops = s.pool.run(stop.signal);
    await waitFor(() => s.started() === 3, "three runs in flight");
    const owners = (await s.running()).map((r) => r.lease!.owner);
    expect(new Set(owners)).toEqual(new Set(["host:42:3", "host:42:4", "host:42:5"]));
    stop.abort();
    s.gates.forEach((g) => g());
    await loops;
  });

  it("without a base the indexes start at 0, as before", async () => {
    const s = await setup({ workers: 2, queued: 0 });
    expect(s.pool.workers.map((w) => w.id)).toEqual(["host:42:0", "host:42:1"]);
  });
});

describe("SF_WORKER_INDEX", () => {
  /** Answers the update run's git calls so the merge is clean, and records the test command's env. */
  class UpdateSandbox extends FakeSandbox {
    testEnvs: Record<string, string>[] = [];
    override async exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
      const ok = (stdout = ""): ExecResult => ({ exit_code: 0, signal: null, stdout, stderr: "", timed_out: false });
      if (cmd[0] !== "git") {
        this.testEnvs.push({ ...(o.env ?? {}) });
        return ok();
      }
      if (cmd[1] === "merge-base") return { ...ok(), exit_code: 1 };
      if (cmd[1] === "merge") return ok();
      return super.exec(h, cmd, o);
    }
  }

  async function poolWith(kind: RunKind, workers: number, indexBase?: number, cpus?: number) {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const { item } = await store.createWorkItem(issue(1), system);
    await store.transition({
      id: item.id, expected_version: 1, patch: { change_ref: "7", allowed_paths: ["docs/"] }, actor: system, reason: "x",
      enqueue: { kind, idempotency_key: kind, ...(kind === "merge-check" ? { input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } } : {}) },
    });
    const sandbox = new UpdateSandbox();
    const runner = new FakeRunner({ triage: (): Partial<AgentRunResult> => ({ output: triageSpec }) });
    const pool = new WorkerPool({
      id_prefix: "host:42", store, sandbox, runner, broker: new FakeBroker(), storage: new MemoryStorage(), clock,
      config: { ...config, workers }, prompts, log: silent, scanner: cleanScanner, toolEnv: { PATH: "/usr/bin" },
      awake: new NoKeepAwake(),
      ...(indexBase !== undefined ? { index_base: indexBase } : {}),
      ...(cpus !== undefined ? { cpus } : {}),
    });
    return { pool, sandbox, runner, store, item, clock };
  }

  it("reaches the agent's environment as the worker's index", async () => {
    const { pool, runner } = await poolWith("triage", 3);
    // Worker 2 alone claims, so the index is known.
    expect(await pool.workers[2]!.tick()).toBe(true);
    expect(runner.specs).toHaveLength(1);
    expect(runner.specs[0]!.env_allowlist).toMatchObject({ SF_WORKER_INDEX: "2" });
  });

  it("is the base plus the worker's position in the pool", async () => {
    const { pool, runner } = await poolWith("triage", 3, 6);
    expect(await pool.workers[1]!.tick()).toBe(true);
    expect(runner.specs[0]!.env_allowlist).toMatchObject({ SF_WORKER_INDEX: "7" });
  });

  it("reaches the test command's environment in the update run, next to the tool env", async () => {
    const { pool, sandbox, store, item } = await poolWith("update", 2);
    expect(await pool.workers[1]!.tick()).toBe(true);
    expect((await store.listRuns(item.id))[0]).toMatchObject({ status: "succeeded", outcome: { data: { result: "pushed" } } });
    expect(sandbox.testEnvs).toEqual([{ PATH: "/usr/bin", SF_WORKER_INDEX: "1" }]);
  });

  it("with the host's CPUs known, a run alone on its host gets SF_TEST_WORKERS = cpus - 1 in the agent's and the test command's env", async () => {
    const triage = await poolWith("triage", 3, undefined, 10);
    expect(await triage.pool.workers[0]!.tick()).toBe(true);
    expect(triage.runner.specs[0]!.env_allowlist).toMatchObject({ SF_WORKER_INDEX: "0", SF_TEST_WORKERS: "9" });
    const update = await poolWith("update", 2, undefined, 10);
    expect(await update.pool.workers[1]!.tick()).toBe(true);
    expect(update.sandbox.testEnvs).toEqual([{ PATH: "/usr/bin", SF_WORKER_INDEX: "1", SF_TEST_WORKERS: "9" }]);
  });

  /** A busy row of another worker process, reported now. */
  const row = (process_id: string, host: string, busy: number) => ({ process_id, pid: 1, host, slots: 3, max_slots: 3, busy, index_base: 0, started_at: "2026-11-18T00:00:00.000Z" as Timestamp });

  it("counts the runs running on this host at claim: the pool's busy slots and other processes' fresh rows on the same host", async () => {
    const { pool, runner, store } = await poolWith("triage", 3, undefined, 10);
    await store.reportWorkerProcess(row("host:7", "host", 1));
    await store.reportWorkerProcess(row("host:8", "host", 1));
    // One busy slot in this pool: the run being claimed.
    expect(await pool.workers[0]!.tick()).toBe(true);
    expect(runner.specs[0]!.env_allowlist).toMatchObject({ SF_TEST_WORKERS: "3" });
  });

  it("does not count rows from another host or rows older than lease_ms", async () => {
    const { pool, runner, store, clock } = await poolWith("triage", 3, undefined, 10);
    await store.reportWorkerProcess(row("host:7", "host", 2));
    clock.advance(config.lease_ms + 1);
    await store.reportWorkerProcess(row("other:9", "other", 3));
    expect(await pool.workers[0]!.tick()).toBe(true);
    expect(runner.specs[0]!.env_allowlist).toMatchObject({ SF_TEST_WORKERS: "9" });
  });

  it("a merge-check run claimed among five runs on ten CPUs gets SF_TEST_WORKERS = 5 in its check commands' env; an update run there gets 2", async () => {
    const check = await poolWith("merge-check", 3, undefined, 10);
    await check.store.reportWorkerProcess(row("host:7", "host", 2));
    await check.store.reportWorkerProcess(row("host:8", "host", 2));
    expect(await check.pool.workers[0]!.tick()).toBe(true);
    expect((await check.store.listRuns(check.item.id))[0]).toMatchObject({ kind: "merge-check", status: "succeeded" });
    expect(check.sandbox.testEnvs.length).toBeGreaterThan(0);
    expect(check.sandbox.testEnvs.every((e) => e.SF_TEST_WORKERS === "5")).toBe(true);
    const update = await poolWith("update", 3, undefined, 10);
    await update.store.reportWorkerProcess(row("host:7", "host", 2));
    await update.store.reportWorkerProcess(row("host:8", "host", 2));
    expect(await update.pool.workers[0]!.tick()).toBe(true);
    expect(update.sandbox.testEnvs).toEqual([{ PATH: "/usr/bin", SF_WORKER_INDEX: "0", SF_TEST_WORKERS: "2" }]);
  });

  it("keeps a run's share when another run starts on the host during it", async () => {
    const { pool, runner, store } = await poolWith("triage", 3, undefined, 10);
    let during: Record<string, string> = {};
    runner.script.triage = async () => {
      await store.reportWorkerProcess(row("host:7", "host", 2));
      during = pool.workers[0]!.slotEnv();
      return { output: triageSpec };
    };
    expect(await pool.workers[0]!.tick()).toBe(true);
    expect(runner.specs[0]!.env_allowlist).toMatchObject({ SF_TEST_WORKERS: "9" });
    expect(during).toMatchObject({ SF_TEST_WORKERS: "9" });
    expect(await pool.hostRuns()).toBe(2);
  });
});

describe("testWorkerShare", () => {
  it("splits the CPUs over the running runs, rounding down, at most cpus - 1, never below 1", () => {
    expect(testWorkerShare(10, 1, "implement")).toBe(9);
    expect(testWorkerShare(10, 3, "implement")).toBe(3);
    expect(testWorkerShare(10, 5, "implement")).toBe(2);
    expect(testWorkerShare(10, 10, "review")).toBe(1);
    expect(testWorkerShare(4, 10, "update")).toBe(1);
    expect(testWorkerShare(1, 1, "implement")).toBe(1);
  });

  it("treats zero runs as one", () => {
    expect(testWorkerShare(8, 0, "implement")).toBe(7);
  });

  it("gives a merge-check run at least half the CPUs, rounded up, still at most cpus - 1 and at least 1", () => {
    expect(testWorkerShare(10, 5, "merge-check")).toBe(5);
    expect(testWorkerShare(10, 10, "merge-check")).toBe(5);
    expect(testWorkerShare(9, 5, "merge-check")).toBe(5);
    expect(testWorkerShare(10, 1, "merge-check")).toBe(9);
    expect(testWorkerShare(2, 5, "merge-check")).toBe(1);
    expect(testWorkerShare(2, 1, "merge-check")).toBe(1);
    expect(testWorkerShare(1, 1, "merge-check")).toBe(1);
  });
});

describe("CountedKeepAwake", () => {
  it("holds on the first hold, releases on the last release, and ignores a release with no hold", async () => {
    const events: string[] = [];
    const awake = new CountedKeepAwake(new RecordingAwake(events));
    await awake.release();
    expect(events).toEqual([]);
    await Promise.all([awake.hold(), awake.hold()]);
    expect(events).toEqual(["hold"]);
    await awake.release();
    expect(events).toEqual(["hold"]);
    await awake.release();
    expect(events).toEqual(["hold", "release"]);
    await awake.hold();
    expect(events).toEqual(["hold", "release", "hold"]);
  });
});
