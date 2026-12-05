import { describe, expect, it } from "vitest";
import { LEASE, claim, claimer, queued, request, setup } from "../helpers/bus-claim.js";

// Contract (design 06-measurement, Run attempts): a claim through the worker's bus claim writes the same attempt
// record in worker_run_attempts as the store's claimRun, and completeRun and the reaper close it as they close claimRun's.

const WORKER = "host:4242:1"; // host:pid:slot

describe("bus claim attempt records", () => {
  it("a claim writes one running attempt record with the worker id and the start", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    const got = (await claim(claimer(store, clock, WORKER)))!;
    expect(await store.listRunAttempts(run.work_item_id)).toEqual([
      {
        run_id: run.id, attempt: 1, worker_id: WORKER, status: "running", started_at: got.started_at,
        finished_at: null, error_code: null, failure_class: null, tokens: 0,
      },
    ]);
    expect(got.started_at).toBe(clock.now().toISOString());
  });

  it("completion closes that record with its status, error code, failure class and tokens", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    const got = (await claim(claimer(store, clock, WORKER)))!;
    clock.advance(5_000);
    const usage = { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null, model: null };
    expect((await store.completeRun(got.id, got.lease!.token, { status: "failed", error_code: "agent_error", detail: "", infra: false, usage })).ok).toBe(true);
    expect(await store.listRunAttempts(run.work_item_id)).toEqual([
      {
        run_id: run.id, attempt: 1, worker_id: WORKER, status: "failed", started_at: got.started_at,
        finished_at: clock.now().toISOString(), error_code: "agent_error", failure_class: "task", tokens: 20,
      },
    ]);
  });

  it("an expired lease closes that record as lease_expired", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    await claim(claimer(store, clock, WORKER));
    clock.advance(LEASE + 1);
    expect(await store.expireLeases(3)).toEqual([run.id]);
    expect(await store.listRunAttempts(run.work_item_id)).toMatchObject([
      { attempt: 1, worker_id: WORKER, status: "lease_expired", error_code: "lease_expired", failure_class: "infra", tokens: 0, finished_at: clock.now().toISOString() },
    ]);
  });

  it("a second claim of the same request writes no second record", async () => {
    const { store, clock } = await setup();
    const run = await queued(store, clock, 1);
    await request(store, clock, run);
    await request(store, clock, run);
    expect((await claim(claimer(store, clock, WORKER)))?.id).toBe(run.id);
    expect(await claim(claimer(store, clock, "host:4242:2"))).toBeNull();
    expect(await claim(claimer(store, clock, WORKER))).toBeNull();
    expect(await store.listRunAttempts(run.work_item_id)).toMatchObject([{ attempt: 1, worker_id: WORKER }]);
  });
});
