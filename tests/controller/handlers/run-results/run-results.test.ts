import { describe, expect, it } from "vitest";
import handler from "../../../../src/controller/handlers/run-results/run-results.handler.js";
import runResults from "../../../../src/controller/units/run-results/run-results.unit.js";
import { envelope } from "../../../../src/shared/envelope.js";
import type { RunOutcome } from "../../../../src/shared/types.js";
import { FakeClock } from "../../../../src/impl/clock/fake-clock.js";
import { ControllerRole } from "../../../../src/runtime/roles/controller-role.js";
import { RUN_COMPLETED, RUN_FAILED } from "../../../../src/worker/index.js";
import { cleanScanner, config, silent } from "../../../helpers/fakes/config.js";
import { FakeAuth } from "../../../helpers/fakes/runner.js";
import { FakeSource } from "../../../helpers/fakes/source.js";
import { claimRequested } from "../../../helpers/bus-claim.js";
import { issue, newStore, system, w1 } from "../../../helpers/store.js";

// A run's end on runs.results (RunCompleted, RunFailed) makes the controller apply that run at once, through the
// run-results unit's apply path; the poll's sweep catches runs whose end sent no message.

const failed = { status: "failed", error_code: "tests_failed", detail: "it broke", infra: false } as RunOutcome;

/** An item RUNNING whose implement run finished failed, not yet applied; `send` hands one runs.results message to the handler. */
async function finished() {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const controller = new ControllerRole({ store, source: new FakeSource(), auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner });
  const { item } = await store.createWorkItem(issue(1), system);
  const t = await store.transition({
    id: item.id, expected_version: item.version, actor: system, reason: "x",
    patch: { stage: "RUNNING" }, enqueue: { kind: "implement", idempotency_key: `${item.id}:implement:l0:r0` },
  });
  if (!t.ok) throw new Error(t.reason);
  const run = (await claimRequested(store, clock, t.enqueued!, w1))!;
  await store.completeRun(run.id, run.lease!.token, failed);
  let n = 0;
  const send = async (type: string, run_id: string) => {
    const m = envelope(
      { type, subject: item.id, idempotency_key: `${run_id}:${++n}`, idempotency_key_ttl_ms: null, payload: { run_id, attempt: 1, kind: "implement", work_item_id: item.id, status: "failed" } },
      { id: null, correlation_id: run_id, project_id: "p", passport_id: null, occurred_at: "2026-12-05T00:00:00.000Z" },
      "worker",
    );
    await handler.handle(m, { db: store.db, decisions: controller, emit: () => {}, recordAlert: async () => {} });
  };
  const runs = () => store.listRuns(item.id);
  const changes = () => store.listStateChanges(item.id);
  return { store, run, send, runs, changes };
}

describe("run-results", () => {
  it("applies a finished run on its RunCompleted message, with no poll tick", async () => {
    const f = await finished();
    await f.send(RUN_COMPLETED, f.run.id);
    const [first, retry] = await f.runs();
    expect(first!.acknowledged_at).not.toBeNull();
    expect(retry).toMatchObject({ kind: "implement", status: "queued" });
    expect((await f.changes()).at(-1)).toMatchObject({ reason: "run_retry_scheduled", detail: { run_id: f.run.id } });
  });

  it("applies a run once when its RunCompleted comes twice", async () => {
    const f = await finished();
    await f.send(RUN_COMPLETED, f.run.id);
    const after = { runs: await f.runs(), changes: await f.changes() };
    await f.send(RUN_COMPLETED, f.run.id);
    expect(await f.runs()).toEqual(after.runs);
    expect(await f.changes()).toEqual(after.changes);
  });

  it("changes nothing for an unknown run or one already acknowledged", async () => {
    const f = await finished();
    const before = { runs: await f.runs(), changes: await f.changes() };
    await f.send(RUN_FAILED, "run_unknown");
    await f.send(RUN_COMPLETED, "run_unknown");
    expect(await f.runs()).toEqual(before.runs);
    expect(await f.changes()).toEqual(before.changes);

    await f.send(RUN_FAILED, f.run.id);
    const acked = { runs: await f.runs(), changes: await f.changes() };
    await f.send(RUN_FAILED, f.run.id);
    expect(await f.runs()).toEqual(acked.runs);
    expect(await f.changes()).toEqual(acked.changes);
  });

  it("sweeps unacknowledged runs each poll interval, not each tick", () => {
    expect(runResults.steps?.find((s) => s.name === "runs")?.every).toBe("poll");
  });
});
