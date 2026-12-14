import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callWrite } from "../src/api/registry.js";
import {
  type ComputerAction, type ComputerDrainDeps, type ComputerGoal, type ComputerGoalAnswer, type ComputerRunAnswer, GOAL_COMMAND, GOAL_TOOL,
  drainComputerQueue, runComputer, runComputerGoal,
} from "../src/computer/computer-run.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMResponse } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import type { ServerDeps } from "../src/ui/server.js";
import { FakeComputer } from "./helpers/fake-computer.js";
import { newStore } from "./helpers/store.js";

// The desktop's FIFO queue (design 05-computer-use, phase 1 of 2 of local-task-tk_875bbcfb): a confirmed run or goal
// that finds the desktop busy answers `queued` with its position, the controller's poll (drainComputerQueue) starts the
// head run once the slot is free or its lease expired, computer.cancel takes a queued run out of line, and a queued goal
// whose held write is no longer confirmed is dropped. Fake Clock, fake computer.

const ROOT = join(import.meta.dirname, "..");
const OWNER = "local:owner" as UserId;
const T0 = "2026-12-06T10:00:00.000Z";

/** A fake computer that records which run held the slot at each key press, and can hold a key press until `open()`. */
class SlotComputer extends FakeComputer {
  readonly pressed: { keys: string; holder: string | null }[] = [];
  private gate: Promise<void> | null = null;
  private release: () => void = () => {};
  constructor(private readonly holder: () => Promise<string | null>) {
    super();
  }
  /** The next key press waits until open() is called. */
  hold(): void {
    this.gate = new Promise((r) => (this.release = r));
  }
  open(): void {
    this.release();
  }
  override async key(keys: string): Promise<void> {
    this.pressed.push({ keys, holder: await this.holder() });
    const gate = this.gate;
    this.gate = null;
    if (gate) await gate;
    return super.key(keys);
  }
}

/** A model that picks `key` until `picks` are used up, then done. */
class KeyModel implements LLMProvider {
  calls = 0;
  constructor(private readonly picks: number, private readonly onCall: () => void = () => {}) {}
  async complete(): Promise<LLMResponse> {
    this.calls++;
    this.onCall();
    const pick = this.calls <= this.picks ? { kind: "key", keys: `k${this.calls}` } : { kind: "done" };
    return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, tool_calls: [{ id: `c${this.calls}`, name: GOAL_TOOL, arguments: JSON.stringify(pick) }] };
  }
}

async function setup(llm: LLMProvider | null = null) {
  const { store, clock } = await newStore(new FakeClock(T0));
  const computer = new SlotComputer(() => store.activeComputerRun());
  let n = 0;
  const d: ComputerDrainDeps = { computer, store, scanner: new PatternEgressScanner(async () => []), banks: [], llm, clock, newRunId: () => `cr_${++n}` };
  const api = { store, scanner: d.scanner, clock, settings: { computer, ask: { llm } } } as unknown as ServerDeps;
  return { d, store, clock, computer, api };
}

const run = (r: unknown) => r as ComputerRunAnswer;
const keys = (k: string): ComputerAction[] => [{ kind: "key", keys: k }];
const GOAL: ComputerGoal = { run_id: "cg_hw_1", goal: "open Notes", step_cap: 25, time_cap_ms: 10 * 60_000, actor_id: OWNER };
/** Awaits the run a drain pass started; fails when it started none. */
async function drained(d: ComputerDrainDeps): Promise<ComputerRunAnswer | ComputerGoalAnswer> {
  const pass = await drainComputerQueue(d);
  expect(pass.started).not.toBeNull();
  return pass.started!.done;
}

describe("a busy desktop queues a confirmed run", () => {
  it("a confirmed run or goal answers queued with the runs ahead of it, not 409, and runs nothing yet", async () => {
    const { d, store, computer } = await setup();
    expect(await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 })).toBe(true);
    expect(await runComputer(d, keys("a"), true)).toMatchObject({ status: "queued", run_id: "cr_1", position: 0, observations: [], reason: null });
    expect(await runComputerGoal(d, GOAL)).toMatchObject({ run_id: GOAL.run_id, status: "queued", position: 1, steps: [] });
    expect(await runComputer(d, keys("b"), true)).toMatchObject({ status: "queued", run_id: "cr_2", position: 2 });
    expect(computer.calls).toEqual([]);
    expect((await store.listComputerQueue()).map((q) => [q.run_id, q.kind])).toEqual([["cr_1", "run"], [GOAL.run_id, "goal"], ["cr_2", "run"]]);
  });

  it("a second queue of the same run writes nothing and answers its position", async () => {
    const { store } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    expect(await store.queueComputerRun({ run_id: "cr_a", kind: "run", request: { actions: [] }, held_id: null })).toBe(0);
    expect(await store.queueComputerRun({ run_id: "cr_b", kind: "run", request: { actions: [] }, held_id: null })).toBe(1);
    expect(await store.queueComputerRun({ run_id: "cr_a", kind: "run", request: { other: true }, held_id: null })).toBe(0);
    expect((await store.listComputerQueue()).map((q) => [q.run_id, q.request])).toEqual([["cr_a", { actions: [] }], ["cr_b", { actions: [] }]]);
  });

  it("a plan-only computer.run never queues and never claims the slot", async () => {
    const { d, store } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    expect(run(await runComputer(d, keys("a"), false)).status).toBe("planned");
    expect(await store.listComputerQueue()).toEqual([]);
    expect(await store.activeComputerRun()).toBe("cr_busy");
    await store.releaseComputerRun("cr_busy");
    expect(run(await runComputer(d, keys("a"), false)).status).toBe("planned");
    expect(await store.activeComputerRun()).toBeNull();
  });
});

describe("the drain starts the head run", () => {
  it("two confirmed runs never overlap: the second starts only after the first releases the slot", async () => {
    const { d, computer } = await setup();
    computer.hold();
    const first = runComputer(d, keys("first"), true);
    await new Promise((r) => setTimeout(r, 10));
    expect(run(await runComputer(d, keys("second"), true))).toMatchObject({ status: "queued", run_id: "cr_2" });
    expect((await drainComputerQueue(d)).started).toBeNull();
    computer.open();
    expect(run(await first).status).toBe("done");
    expect(run(await drained(d)).status).toBe("done");
    expect(computer.pressed).toEqual([{ keys: "first", holder: "cr_1" }, { keys: "second", holder: "cr_2" }]);
  });

  it("a queued run starts by itself after the run ahead releases the slot", async () => {
    const { d, store, computer } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await runComputer(d, keys("a"), true);
    expect((await drainComputerQueue(d)).started).toBeNull();
    await store.releaseComputerRun("cr_busy");
    expect(run(await drained(d)).status).toBe("done");
    expect(computer.pressed).toEqual([{ keys: "a", holder: "cr_1" }]);
    expect(await store.listComputerQueue()).toEqual([]);
    expect(await store.activeComputerRun()).toBeNull();
  });

  it("a queued run starts after a crashed run's lease expires on the store's Clock", async () => {
    const { d, store, clock, computer } = await setup();
    await store.claimComputerRun({ run_id: "cr_crashed", lease_ms: 60_000 });
    await runComputer(d, keys("a"), true);
    clock.advance(59_999);
    expect((await drainComputerQueue(d)).started).toBeNull();
    clock.advance(1);
    expect(run(await drained(d)).status).toBe("done");
    expect(computer.pressed).toEqual([{ keys: "a", holder: "cr_1" }]);
  });

  it("two controller polls at once never start two runs: the slot and the head row change in one transaction", async () => {
    const { d, store, computer } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await runComputer(d, keys("a"), true);
    await runComputer(d, keys("b"), true);
    await store.releaseComputerRun("cr_busy");
    const passes = await Promise.all([drainComputerQueue(d), drainComputerQueue(d)]);
    const started = passes.flatMap((p) => (p.started ? [p.started] : []));
    expect(started.map((s) => s.run_id)).toEqual(["cr_1"]);
    await started[0]!.done;
    expect(computer.pressed.map((p) => p.keys)).toEqual(["a"]);
    expect((await store.listComputerQueue()).map((q) => q.run_id)).toEqual(["cr_2"]);
  });

  it("a start changes neither the slot nor the row when the lease is live or the run is not the head", async () => {
    const { store } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await store.queueComputerRun({ run_id: "cr_a", kind: "run", request: {}, held_id: null });
    await store.queueComputerRun({ run_id: "cr_b", kind: "run", request: {}, held_id: null });
    expect(await store.startQueuedComputerRun({ run_id: "cr_a", lease_ms: 60_000 })).toBe(false);
    expect((await store.listComputerQueue()).map((q) => q.run_id)).toEqual(["cr_a", "cr_b"]);
    await store.releaseComputerRun("cr_busy");
    expect(await store.startQueuedComputerRun({ run_id: "cr_b", lease_ms: 60_000 })).toBe(false);
    expect(await store.activeComputerRun()).toBeNull();
    const both = await Promise.all([store.startQueuedComputerRun({ run_id: "cr_a", lease_ms: 60_000 }), store.startQueuedComputerRun({ run_id: "cr_a", lease_ms: 60_000 })]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await store.activeComputerRun()).toBe("cr_a");
    expect((await store.listComputerQueue()).map((q) => q.run_id)).toEqual(["cr_b"]);
  });

  it("two tasks with two desktop bursts each run N, K, M, L, one burst at a time, each holding the desktop only while its actions run", async () => {
    const { d, store, computer } = await setup();
    // Task 1's burst N holds the desktop; task 2's burst K waits in line.
    computer.hold();
    const n = runComputer(d, keys("N"), true);
    await new Promise((r) => setTimeout(r, 10));
    expect(run(await runComputer(d, keys("K"), true))).toMatchObject({ status: "queued", position: 0 });
    computer.open();
    await n;
    expect(await store.activeComputerRun()).toBeNull(); // N released the desktop between task 1's bursts
    // Task 1's next burst M waits behind K like any other, though the desktop is free.
    expect(run(await runComputer(d, keys("M"), true))).toMatchObject({ status: "queued", position: 1 });
    computer.hold();
    const k = await drainComputerQueue(d);
    await new Promise((r) => setTimeout(r, 10));
    // Task 2's next burst L arrives while K runs, behind M.
    expect(run(await runComputer(d, keys("L"), true))).toMatchObject({ status: "queued", position: 1 });
    expect((await drainComputerQueue(d)).started).toBeNull();
    computer.open();
    await k.started!.done;
    await drained(d);
    await drained(d);
    expect(computer.pressed).toEqual([{ keys: "N", holder: "cr_1" }, { keys: "K", holder: "cr_2" }, { keys: "M", holder: "cr_3" }, { keys: "L", holder: "cr_4" }]);
    expect(await store.activeComputerRun()).toBeNull();
  });
});

describe("a queued goal keeps its caps", () => {
  it("keeps its step cap, and its time cap starts when it gets the slot", async () => {
    const { d, store, clock } = await setup(new KeyModel(10, () => clock.advance(20_000)));
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 30 * 60_000 });
    expect(await runComputerGoal(d, { ...GOAL, step_cap: 2, time_cap_ms: 60_000 })).toMatchObject({ status: "queued" });
    expect((await store.listComputerQueue())[0]!.request).toMatchObject({ goal: "open Notes", step_cap: 2, time_cap_ms: 60_000 });
    clock.advance(20 * 60_000); // queued far longer than its time cap
    await store.releaseComputerRun("cr_busy");
    const r = (await drained(d)) as ComputerGoalAnswer;
    expect(r).toMatchObject({ status: "stopped", reason: "Step 3: the step cap of 2 steps was reached." });
    expect(r.steps).toHaveLength(2);
  });

  it("its time cap still stops it, counted from the slot", async () => {
    const { d, store, clock } = await setup(new KeyModel(10, () => clock.advance(20_000)));
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 30 * 60_000 });
    await runComputerGoal(d, { ...GOAL, time_cap_ms: 60_000 });
    clock.advance(20 * 60_000);
    await store.releaseComputerRun("cr_busy");
    const r = (await drained(d)) as ComputerGoalAnswer;
    expect(r).toMatchObject({ status: "stopped", reason: expect.stringMatching(/the time cap of 1 minutes was reached/) });
    expect(r.steps.length).toBeGreaterThan(0);
  });
});

describe("a queued goal whose held write is no longer confirmed", () => {
  it("is dropped from the queue and never runs", async () => {
    const { d, store, api, computer } = await setup(new KeyModel(0));
    const { write } = await store.holdWrite({ key: "cg_t1", command: GOAL_COMMAND, args: ["open Notes"], actor: "service:chat" as UserId, mode: "full" });
    await store.answerHeldWrite({ id: write.id, from: "pending", to: "confirmed" });
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await runComputer(d, keys("behind"), true);
    expect(await callWrite(REGISTRY, api, "computer.goal", { held_id: write.id }, OWNER)).toMatchObject({ status: 200, value: { run_id: `cg_${write.id}`, status: "queued", position: 1 } });
    expect(await store.answerHeldWrite({ id: write.id, from: "confirmed", to: "refused" })).toBe(true);
    await store.releaseComputerRun("cr_busy");
    const pass = await drainComputerQueue(d);
    expect(pass.dropped).toEqual([{ run_id: `cg_${write.id}`, why: "its held write is refused" }]);
    await pass.started!.done;
    expect(await store.listComputerQueue()).toEqual([]);
    expect(await store.getComputerGoal(`cg_${write.id}`)).toBeNull();
    expect(computer.pressed.map((p) => p.keys)).toEqual(["behind"]);
  });
});

describe("a queued run the owner no longer expects", () => {
  it("a run that waited over 30 minutes is dropped, never started, and its goal's held write is refused", async () => {
    const { d, store, clock, api, computer } = await setup(new KeyModel(0));
    const { write } = await store.holdWrite({ key: "cg_t2", command: GOAL_COMMAND, args: ["open Notes"], actor: "service:chat" as UserId, mode: "full" });
    await store.answerHeldWrite({ id: write.id, from: "pending", to: "confirmed" });
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await callWrite(REGISTRY, api, "computer.goal", { held_id: write.id }, OWNER);
    await runComputer(d, keys("late"), true);
    clock.advance(30 * 60_000 + 1);
    const pass = await drainComputerQueue(d);
    expect(pass.started).toBeNull();
    expect(pass.dropped.map((x) => x.why)).toEqual(["it waited over 30 minutes; ask for it again", "it waited over 30 minutes; ask for it again"]);
    expect((await store.getHeldWrite(write.id))!.status).toBe("refused");
    expect(computer.pressed).toEqual([]);
  });

  it("starts nothing while Stop all agents holds, and starts again after it ends", async () => {
    const { d, store, computer } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await runComputer(d, keys("waits"), true);
    await store.releaseComputerRun("cr_busy");
    await store.pauseWorkers({ all: true }, OWNER);
    expect((await drainComputerQueue(d)).started).toBeNull();
    expect(computer.pressed).toEqual([]);
    expect(await store.listComputerQueue()).toHaveLength(1);
    await store.resumeWorkers();
    await drained(d);
    expect(computer.pressed.map((p) => p.keys)).toEqual(["waits"]);
  });
});

describe("computer.cancel", () => {
  const cap = (id: string) => REGISTRY.capabilities.find((c) => c.id === id)!;

  it("is declared once, an owner POST with a schema and a description that refuses to stop a running run", () => {
    expect(REGISTRY.capabilities.filter((c) => c.id === "computer.cancel")).toHaveLength(1);
    expect(cap("computer.cancel")).toMatchObject({ area: "computer", method: "POST", permission: "owner", path: "/api/v1/computer/cancel" });
    expect(Object.keys(cap("computer.cancel").input.fields)).toEqual(["run_id"]);
    expect(cap("computer.cancel").description).toMatch(/never stops a run that already holds the desktop/);
    expect(cap("computer.run").description).toMatch(/answers `queued`/);
    expect(cap("computer.goal").description).toMatch(/answers `queued`/);
    const client = readFileSync(join(ROOT, "web/src/api/generated.ts"), "utf8");
    expect(client).toContain('"/api/v1/computer/cancel"');
    expect(client).toMatch(/"planned" \| "queued" \| "done" \| "stopped"/);
    expect(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")).toContain('"operationId": "computer.cancel"');
  });

  it("removes a queued run and the next one moves up; a running run is refused, an unknown one is 404", async () => {
    const { d, store, api, computer } = await setup();
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    for (const k of ["a", "b", "c"]) await runComputer(d, keys(k), true);
    expect(await callWrite(REGISTRY, api, "computer.cancel", { run_id: "cr_2" }, OWNER)).toMatchObject({ status: 200, value: { run_id: "cr_2" } });
    expect((await store.listComputerQueue()).map((q) => q.run_id)).toEqual(["cr_1", "cr_3"]);
    expect(await store.queueComputerRun({ run_id: "cr_3", kind: "run", request: {}, held_id: null })).toBe(1);
    expect(await callWrite(REGISTRY, api, "computer.cancel", { run_id: "cr_busy" }, OWNER)).toMatchObject({ status: 409 });
    expect(await callWrite(REGISTRY, api, "computer.cancel", { run_id: "cr_2" }, OWNER)).toMatchObject({ status: 404 });
    expect(await store.activeComputerRun()).toBe("cr_busy");
    await store.releaseComputerRun("cr_busy");
    await drained(d);
    await drained(d);
    expect(computer.pressed.map((p) => p.keys)).toEqual(["a", "c"]);
  });

  it("cancelling a queued goal refuses its held write, so it never runs", async () => {
    const { store, api } = await setup(new KeyModel(0));
    const { write } = await store.holdWrite({ key: "cg_t2", command: GOAL_COMMAND, args: ["open Notes"], actor: "service:chat" as UserId, mode: "full" });
    await store.answerHeldWrite({ id: write.id, from: "pending", to: "confirmed" });
    await store.claimComputerRun({ run_id: "cr_busy", lease_ms: 60_000 });
    await callWrite(REGISTRY, api, "computer.goal", { held_id: write.id }, OWNER);
    expect(await callWrite(REGISTRY, api, "computer.cancel", { run_id: `cg_${write.id}` }, OWNER)).toMatchObject({ status: 200 });
    expect((await store.getHeldWrite(write.id))?.status).toBe("refused");
    expect(await store.listComputerQueue()).toEqual([]);
  });
});
