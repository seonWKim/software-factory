import { describe, expect, it } from "vitest";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import type { Timestamp, WorkerId } from "../../src/shared/types.js";
import { Worker } from "../../src/worker/index.js";
import { ALL, claim, claimer, queued, request, setup, unacked } from "../helpers/bus-claim.js";
import { FakeBroker } from "../helpers/fakes/broker.js";
import { cleanScanner, config, prompts, silent } from "../helpers/fakes/config.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "../helpers/fakes/runner.js";

// The worker's bus claim (design 10-event-bus, 2026-12-06): a worker leases a run from a RunRequested on runs.requests
// it meets, with one conditional update, and leases nothing while a claim pause is active or the slot cap is full.

describe("worker bus claim", () => {
  it("leases a requested run it meets, opens its attempt, and acks the request", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    const got = await claim(claimer(store, clock, "w1"));
    expect(got).toMatchObject({ id: run.id, status: "running", attempt: 1, lease: { owner: "w1" } });
    expect(await store.listRunAttempts(run.work_item_id)).toMatchObject([{ attempt: 1, worker_id: "w1", status: "running" }]);
    expect(await unacked(store)).toBe(0);
  });

  it("a worker that does not offer the run's kind takes no request; one that does takes it", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1, "review");
    await request(store, clock, run);
    expect(await claim(claimer(store, clock, "w1"), ["triage"])).toBeNull();
    expect(await unacked(store)).toBe(1);
    expect((await claim(claimer(store, clock, "w2"), ["review"]))?.id).toBe(run.id);
  });

  it("leases nothing while a claim pause is active, then leases once it ends", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    await store.pauseClaims(new Date(clock.now().getTime() + 60_000).toISOString() as Timestamp);
    const w = claimer(store, clock, "w1");
    expect(await claim(w)).toBeNull();
    expect((await store.getRun(run.id))?.status).toBe("queued");
    clock.advance(61_000);
    expect((await claim(w))?.id).toBe(run.id);
  });

  it("leases nothing while the slot cap is full, but a merge check takes the one slot beyond it", async () => {
    const { store, clock } = await setup();
    const running = await queued(store, clock, 1);
    await request(store, clock, running);
    const w = claimer(store, clock, "w1");
    expect((await claim(w, ALL, 1))?.id).toBe(running.id);
    const next = await queued(store, clock, 2);
    await request(store, clock, next);
    expect(await claim(w, ALL, 1)).toBeNull();
    expect((await store.getRun(next.id))?.status).toBe("queued");
    const check = await queued(store, clock, 3, "merge-check");
    await request(store, clock, check);
    expect((await claim(w, ALL, 1))?.id).toBe(check.id);
  });

  it("leases nothing from a request the run scheduler withdrew, and acks it", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    // The run may no longer start (a claim pause here), so the scheduler's plan withdraws its request; its message stays.
    await store.pauseClaims(new Date(clock.now().getTime() + 60_000).toISOString() as Timestamp);
    const plan = await store.planRunRequests({ workers: 4 });
    expect(plan.withdraw).toEqual([{ run_id: run.id, attempt: run.attempt }]);
    for (const key of plan.withdraw) await store.withdrawRunRequest(key);
    clock.advance(61_000); // the pause ends; no scheduler tick has requested the run again
    expect(await claim(claimer(store, clock, "w1"))).toBeNull();
    expect((await store.getRun(run.id))?.status).toBe("queued");
    expect(await unacked(store)).toBe(0);
  });

  it("two workers never lease the same run, and a request published twice leases once", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    await request(store, clock, run);
    const got = await Promise.all([claim(claimer(store, clock, "w1")), claim(claimer(store, clock, "w2"))]);
    expect(got.filter((r) => r !== null).map((r) => r!.id)).toEqual([run.id]);
    expect(await claim(claimer(store, clock, "w3"))).toBeNull();
    expect(await store.listRunAttempts(run.work_item_id)).toHaveLength(1);
    expect(await unacked(store)).toBe(0);
  });

  it("the worker tick claims a requested run through the bus", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    const worker = new Worker({
      id: "w1" as WorkerId, store, sandbox: new FakeSandbox(), runner: new FakeRunner({}), broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config: { ...config, workers: 4 }, prompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
    });
    expect(await worker.tick()).toBe(true);
    expect(await unacked(store)).toBe(0);
    expect(await store.listRunAttempts(run.work_item_id)).toMatchObject([{ worker_id: "w1" }]);
  });
});
