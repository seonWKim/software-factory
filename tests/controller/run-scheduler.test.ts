import { describe, expect, it } from "vitest";
import { Router, type ControllerUnits } from "../../src/controller/index.js";
import { Kernel } from "../../src/controller/units/kernel.js";
import runSchedulerUnit from "../../src/controller/units/run-scheduler/run-scheduler.unit.js";
import type { ControllerDeps } from "../../src/core/controller-deps.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import type { Draft } from "../../src/shared/envelope.js";
import type { RunKind, WorkItemId, WorkItemPatch } from "../../src/shared/types.js";
import { tickAt } from "../../src/shared/ticks/tick-generator.js";
import { config, silent, cleanScanner } from "../helpers/fakes/config.js";
import { ALL, LEASE, claimRequested } from "../helpers/bus-claim.js";
import { issue, newStore, system } from "../helpers/store.js";

// The run scheduler (design 05-dependencies, run scheduler): each tick it makes claimRun's start decision and publishes
// one RunRequested on runs.requests per run that may start, up to the per-factory cap counted over running runs plus
// requests not yet claimed, recorded once per run and attempt in controller_run_requests.

const WORKER = "src/worker/runner.ts"; // under a default hotspot folder (weight 3.0): two items changing it hold each other

async function setup() {
  const { store, clock } = await newStore(new FakeClock(new Date("2026-12-05T10:00:00Z")));
  return { store: store as SqlFactoryStore, clock };
}

/** A controller over `store` with only the run-scheduler unit and a `workers` cap; `sent` holds every published draft. */
function controller(store: SqlFactoryStore, clock: FakeClock, cap: { workers: number }) {
  const sent: Draft[] = [];
  const settings = { config: () => config, workers: () => cap.workers, projectWorkers: () => null, refresh: async () => {} };
  const deps = { store, clock, config, scanner: cleanScanner, log: silent, auth: {}, settings, sources: [] } as unknown as ControllerDeps;
  const none = async () => { throw new Error("not used"); };
  const emit = async (d: Draft) => void sent.push(d);
  const k = new Kernel(deps, { record: none, announce: none, emit, actions: none, byKey: none }, { beforeMerge: none });
  const r = new Router([runSchedulerUnit] as unknown as ControllerUnits, k, {
    kinds: [], messages: [], guard: async (_w, fn) => fn(), reader: k.reader, commit: (d) => k.commit(d), now: () => tickAt("event", 1, clock.now().getTime()),
  });
  return { sent, tick: () => r.step("run scheduler", tickAt("poll", 1, clock.now().getTime())) };
}

/** Item `n` with `patch` (stage RUNNING) and one queued run of `kind`. */
async function item(store: SqlFactoryStore, clock: FakeClock, n: number, kind: RunKind = "triage", patch: WorkItemPatch = {}): Promise<WorkItemId> {
  const { item } = await store.createWorkItem(issue(n), system);
  await store.transition({ id: item.id, expected_version: 1, patch: { stage: "RUNNING", ...patch }, actor: system, reason: "x" });
  await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind, idempotency_key: `${n}:${kind}` } });
  clock.advance(1_000); // created_at orders the items as written
  return item.id;
}

const runOf = async (store: SqlFactoryStore, id: WorkItemId) => (await store.listRuns(id))[0]!;
const requested = (sent: Draft[]) => sent.map((d) => (d.payload as { run_id: string; attempt: number }).run_id);
const rows = (store: SqlFactoryStore) =>
  store.db.all("SELECT run_id, attempt, withdrawn_at FROM controller_run_requests ORDER BY run_id, attempt");
/** Item `id`'s queued run, requested and leased by a worker's bus claim. */
const claim = async (store: SqlFactoryStore, clock: FakeClock, id: WorkItemId) => claimRequested(store, clock, await runOf(store, id), "worker-1", ALL);

describe("run scheduler", () => {
  it("a queued run that fits gets one RunRequested with its requires from requiresOf(run)", async () => {
    const { store, clock } = await setup();
    const a = await item(store, clock, 1);
    const c = controller(store, clock, { workers: 2 });
    await c.tick();
    const run = await runOf(store, a);
    expect(c.sent).toEqual([expect.objectContaining({
      type: "RunRequested", subject: run.id,
      payload: { run_id: run.id, attempt: 0, kind: "triage", work_item_id: a, requires: ["kind=triage"] },
    })]);
    expect(await rows(store)).toEqual([{ run_id: run.id, attempt: 0, withdrawn_at: null }]);
  });

  it("a repeated tick for the same run and attempt publishes nothing more", async () => {
    const { store, clock } = await setup();
    await item(store, clock, 1);
    const c = controller(store, clock, { workers: 2 });
    await c.tick();
    await c.tick();
    expect(c.sent).toHaveLength(1);
    expect(await rows(store)).toHaveLength(1);
  });

  it("a run held by a running item gets no RunRequested until its hold ends", async () => {
    const { store, clock } = await setup();
    const files = { files_to_change: [WORKER], allowed_paths: ["src/worker/"] };
    const a = await item(store, clock, 1, "implement", files);
    const b = await item(store, clock, 2, "implement", files);
    const first = (await claim(store, clock, a))!;
    expect(first.work_item_id).toBe(a);
    const c = controller(store, clock, { workers: 3 });
    await c.tick();
    expect(c.sent).toEqual([]);
    // The plan records the held run's claim decision, as claimRun does: holder, cost and the hold's start.
    const held = { run_id: (await runOf(store, b)).id, decision: "held", holder_work_item_id: a, holder_kind: "running", cost: 3, threshold: 2.5, held_since: clock.now().toISOString(), approved_by: null };
    expect(await store.listClaimDecisions(b)).toEqual([expect.objectContaining({ ...held, at: clock.now().toISOString() })]);
    // A later tick with the same decision writes nothing: the hold keeps its start and the row its time.
    const at = clock.now().toISOString();
    clock.advance(60_000);
    await c.tick();
    expect(await store.listClaimDecisions(b)).toEqual([expect.objectContaining({ ...held, at })]);
    await store.completeRun(first.id, first.lease!.token, { status: "succeeded", summary: "", data: {} });
    await c.tick();
    expect(requested(c.sent)).toEqual([(await runOf(store, b)).id]);
  });

  it("a run_after_minutes hold times out on the time it started, with no claimRun", async () => {
    const { store, clock } = await setup();
    const files = { files_to_change: [WORKER], allowed_paths: ["src/worker/"] };
    const a = await item(store, clock, 1, "implement", files);
    const b = await item(store, clock, 2, "implement", files);
    await claim(store, clock, a);
    const c = controller(store, clock, { workers: 3 });
    await c.tick(); // the hold starts: the default hold_policy runs it after 120 minutes
    const start = clock.now().toISOString();
    clock.advance(119 * 60_000);
    await c.tick();
    expect(c.sent).toEqual([]);
    expect((await store.listClaimDecisions(b))[0]).toMatchObject({ decision: "held", held_since: start });
    clock.advance(60_000);
    await c.tick();
    expect(requested(c.sent)).toEqual([(await runOf(store, b)).id]);
    expect((await store.listClaimDecisions(b))[0]).toMatchObject({ decision: "timed_out", held_since: start });
  });

  it("an open PR holds an overlapping run; an older held run holds a newer one", async () => {
    const { store, clock } = await setup();
    const files = { files_to_change: [WORKER], allowed_paths: ["src/worker/"] };
    await item(store, clock, 1, "review", { ...files, change_ref: "7", pr_files: [WORKER] });
    await item(store, clock, 2, "implement", files);
    await item(store, clock, 3, "implement", files);
    const c = controller(store, clock, { workers: 5 });
    await c.tick();
    // Only the PR's review is requested: item 2 waits for the PR, item 3 for item 2.
    expect(c.sent.map((d) => (d.payload as { kind: string }).kind)).toEqual(["review"]);
  });

  it("with the cap full (running runs plus requests not yet claimed) nothing goes out; a merge-check takes one slot beyond", async () => {
    const { store, clock } = await setup();
    const one = await item(store, clock, 1);
    await item(store, clock, 2);
    await claim(store, clock, one); // item 1's run: one running
    await item(store, clock, 3);
    const c = controller(store, clock, { workers: 2 });
    await c.tick();
    expect(c.sent).toHaveLength(1); // one running + one request = the cap
    const check = await item(store, clock, 4, "merge-check");
    await item(store, clock, 5);
    await c.tick();
    expect(requested(c.sent).slice(1)).toEqual([(await runOf(store, check)).id]);
    await c.tick();
    expect(c.sent).toHaveLength(2);
  });

  it("a run-next run is requested before the other queued runs", async () => {
    const { store, clock } = await setup();
    await item(store, clock, 1);
    const b = await item(store, clock, 2);
    await store.runNext(b);
    const c = controller(store, clock, { workers: 1 });
    await c.tick();
    expect(requested(c.sent)).toEqual([(await runOf(store, b)).id]);
  });

  it("a requeued attempt is requested again; the first attempt's request is kept", async () => {
    const { store, clock } = await setup();
    const a = await item(store, clock, 1);
    const c = controller(store, clock, { workers: 1 });
    await c.tick();
    await claim(store, clock, a);
    clock.advance(LEASE + 1);
    await store.expireLeases(5);
    const run = await runOf(store, a);
    expect(run).toMatchObject({ status: "queued", attempt: 1 });
    await c.tick();
    expect(c.sent.map((d) => d.idempotency_key)).toEqual([`run-requested:${run.id}:0`, `run-requested:${run.id}:1`]);
    expect(await rows(store)).toEqual([
      { run_id: run.id, attempt: 0, withdrawn_at: null },
      { run_id: run.id, attempt: 1, withdrawn_at: null },
    ]);
  });

  it("two controllers ticking on one store record one request per run and attempt", async () => {
    const { store, clock } = await setup();
    await item(store, clock, 1);
    await item(store, clock, 2);
    const x = controller(store, clock, { workers: 5 });
    const y = controller(store, clock, { workers: 5 });
    await Promise.all([x.tick(), y.tick()]);
    await Promise.all([x.tick(), y.tick()]);
    expect(await rows(store)).toHaveLength(2);
    // Any copy both published carries one idempotency key per run and attempt, so the bus keeps one.
    expect(new Set([...x.sent, ...y.sent].map((d) => d.idempotency_key)).size).toBe(2);
  });

  it("a request whose run may no longer start is withdrawn on a later tick, so it frees its slot", async () => {
    const { store, clock } = await setup();
    const files = { files_to_change: [WORKER], allowed_paths: ["src/worker/"] };
    const a = await item(store, clock, 1, "implement", files);
    const c = controller(store, clock, { workers: 1 });
    await c.tick();
    const held = await runOf(store, a);
    expect(requested(c.sent)).toEqual([held.id]);
    // An open PR now overlaps it: the request is withdrawn and the slot goes to the next run.
    await item(store, clock, 2, "review", { ...files, change_ref: "9", pr_files: [WORKER] });
    await c.tick();
    expect(await rows(store)).toContainEqual({ run_id: held.id, attempt: 0, withdrawn_at: clock.now().toISOString() });
    expect(c.sent.map((d) => (d.payload as { kind: string }).kind)).toEqual(["implement", "review"]);
  });
});
