import { describe, expect, it } from "vitest";
import { topicTables } from "../src/bus/index.js";
import { attachRunEndPublisher } from "../src/impl/store/sql/run-ends.js";
import type { Envelope } from "../src/shared/envelope.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import type { Run } from "../src/shared/types.js";
import { WorkerBus } from "../src/worker/bus.js";
import { runEndMessage } from "../src/worker/run-results.js";
import { claimRequested, queued, setup } from "./helpers/bus-claim.js";

// A run's end is written to worker_outbox in its own transaction; the worker's relay publishes it on runs.results.

async function fixture() {
  const { store, clock } = await setup();
  const wb = new WorkerBus({ db: store.db, consumerId: "w", announce: async () => 0 });
  await wb.bus();
  attachRunEndPublisher(store, async (tx, ends) => (await wb.bus()).publish(tx, ends.map(runEndMessage)));
  const outbox = async () => (await store.db.all("SELECT envelope FROM worker_outbox ORDER BY seq")).map((r) => JSON.parse(String(r.envelope)) as Envelope);
  const claimed = async (n: number): Promise<Run> => {
    const run = await queued(store, clock, n);
    return (await claimRequested(store, clock, run, "w1"))!;
  };
  return { store, clock, wb, outbox, claimed };
}

const OK = { status: "succeeded", summary: "s", data: {} } as const;
const key = (run: Run) => `${run.id}:${run.attempt}`;

describe("a run's end on the worker outbox", () => {
  it("a succeeded run writes one RunCompleted with the run id and attempt as its key", async () => {
    const f = await fixture();
    const run = await f.claimed(1);
    expect((await f.store.completeRun(run.id, run.lease!.token, OK)).ok).toBe(true);
    const rows = await f.outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "RunCompleted", idempotency_key: key(run) });
    expect(rows[0]!.payload).toEqual({ run_id: run.id, attempt: run.attempt, kind: run.kind, work_item_id: run.work_item_id, status: "succeeded" });
  });

  it("a failed run writes RunFailed", async () => {
    const f = await fixture();
    const run = await f.claimed(2);
    await f.store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "x", detail: "d", infra: false });
    const rows = await f.outbox();
    expect(rows.map((r) => r.type)).toEqual(["RunFailed"]);
    expect(rows[0]!.payload.status).toBe("failed");
  });

  it("a repeated end writes no second message", async () => {
    const f = await fixture();
    const run = await f.claimed(3);
    await f.store.completeRun(run.id, run.lease!.token, OK);
    expect((await f.store.completeRun(run.id, run.lease!.token, OK)).ok).toBe(false);
    expect(await f.outbox()).toHaveLength(1);
  });

  it("a rolled-back end publishes nothing", async () => {
    const f = await fixture();
    const run = await f.claimed(4);
    attachRunEndPublisher(f.store, async () => { throw new Error("outbox down"); });
    await expect(f.store.completeRun(run.id, run.lease!.token, OK)).rejects.toThrow("outbox down");
    expect((await f.store.getRun(run.id))!.status).toBe("running");
    expect(await f.outbox()).toHaveLength(0);
  });

  it("the reaper's abandoned run writes RunFailed; a requeued one writes nothing", async () => {
    const f = await fixture();
    const run = await f.claimed(5);
    f.clock.advance(120_000);
    await f.store.expireLeases(1); // attempt 1 of 1: abandoned
    const rows = await f.outbox();
    expect(rows.map((r) => r.type)).toEqual(["RunFailed"]);
    expect(rows[0]!.idempotency_key).toBe(key(run));

    const g = await fixture();
    await g.claimed(6);
    g.clock.advance(120_000);
    await g.store.expireLeases(3); // requeued
    expect(await g.outbox()).toHaveLength(0);
  });

  it("the worker's relay publishes the message on runs.results", async () => {
    const f = await fixture();
    const run = await f.claimed(7);
    await f.store.completeRun(run.id, run.lease!.token, OK);
    await (await f.wb.bus()).relay(tickAt("relay", 1, f.clock.now().getTime()));
    const rows = await f.store.db.all(`SELECT * FROM ${topicTables("runs.results").messages}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "RunCompleted", idempotency_key: key(run) });
  });

  it("the message builder is src/worker/run-results.ts", () => {
    const m = runEndMessage({ run_id: "r", attempt: 2, kind: "implement", work_item_id: "w", status: "cancelled", project_id: "p", occurred_at: "2026-12-11T00:00:00.000Z" });
    expect(m).toMatchObject({ type: "RunFailed", subject: "w", idempotency_key: "r:2", producer: "worker", project_id: "p" });
  });
});
