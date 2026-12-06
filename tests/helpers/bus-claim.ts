import { SqlBus, ensureTopicTables, topicTables } from "../../src/bus/index.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { CoordinationSettings } from "../../src/shared/stores/coordination.js";
import { envelope } from "../../src/shared/envelope.js";
import { tickAt } from "../../src/shared/ticks/tick-generator.js";
import type { Run, RunKind, WorkItemId, WorkerId } from "../../src/shared/types.js";
import { roleRegistry } from "../../src/runtime/roles/outbound-role.js";
import { BusClaim } from "../../src/worker/claim.js";
import { requiresOf } from "../../src/worker/capabilities.js";
import RUNS_REQUESTS, { RUN_REQUESTED } from "../../src/worker/topics/runs-requests.topic.js";
import { issue, newStore, system } from "./store.js";

// Fixtures for the worker's bus claim (src/worker/claim.ts): a store with queued runs, their RunRequested on
// runs.requests as the run scheduler publishes it, and a BusClaim per worker id.

export const LEASE = 60_000;
export const ALL: RunKind[] = ["triage", "implement", "review", "update", "resolve", "merge-check"];

export async function setup() {
  const { store, clock } = await newStore(new FakeClock(new Date("2026-12-06T10:00:00Z")));
  return { store: store as SqlFactoryStore, clock };
}

/** Item `n` with one queued run of `kind`. */
export async function queued(store: SqlFactoryStore, clock: FakeClock, n: number, kind: RunKind = "triage"): Promise<Run> {
  const { item } = await store.createWorkItem(issue(n), system);
  await store.transition({ id: item.id, expected_version: 1, patch: { stage: "RUNNING" }, actor: system, reason: "x" });
  await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind, idempotency_key: `${n}:${kind}` } });
  clock.advance(1_000);
  return (await store.listRuns(item.id as WorkItemId))[0]!;
}

/** The runs.requests tables, made if missing as the controller role does at start; no other topic's. */
const requestTables = ({ db }: SqlFactoryStore) =>
  ensureTopicTables({ dialect: db.dialect.name, all: (s, p) => db.all(s, p), run: (s, p) => db.run(s, p) }, [RUNS_REQUESTS]);

/**
 * RunRequested for `run` as the run scheduler publishes it: its request row, then through controller_outbox and the
 * relay. The relay knows every discovered topic, as the controller role's does, so it also moves what a controller in
 * the test left in that outbox (that controller made those topics' tables).
 */
export async function request(store: SqlFactoryStore, clock: { now(): Date }, run: Run): Promise<void> {
  const db = store.db;
  await store.recordRunRequest({ run_id: run.id, attempt: run.attempt });
  await requestTables(store);
  const topics = (await roleRegistry([])).topics.map((t) => t.descriptor);
  const bus = new SqlBus().component({ db, component: "controller", topics, consumerId: "controller" });
  const at = clock.now().toISOString();
  const m = envelope({
    type: RUN_REQUESTED, subject: run.id, idempotency_key: `run-requested:${run.id}:${run.attempt}`, idempotency_key_ttl_ms: null,
    payload: { run_id: run.id, attempt: run.attempt, kind: run.kind, work_item_id: run.work_item_id, requires: requiresOf(run) },
  }, { id: "cause", correlation_id: "cause", project_id: "test", passport_id: null, occurred_at: at }, "controller");
  await store.db.transaction((tx) => bus.publish(tx, [m]));
  await bus.relay(tickAt("relay", 1, clock.now().getTime()));
}

export const claimer = (store: SqlFactoryStore, clock: { now(): Date }, id: string) =>
  new BusClaim({ db: store.db, id: id as WorkerId, clock, getRun: (r) => store.getRun(r) });
export const claim = (c: BusClaim, kinds: readonly RunKind[] = ALL, workers = 4, lease_ms = LEASE) => c.claim({ kinds, lease_ms, workers });

/** `run` requested (request), then leased by worker `id`'s bus claim offering `kinds`. */
export async function claimRequested(
  store: FactoryStore, clock: { now(): Date }, run: Run, id: string, kinds: readonly RunKind[] = [run.kind], lease_ms = LEASE,
): Promise<Run | null> {
  const s = store as SqlFactoryStore;
  await request(s, clock, run);
  return claim(claimer(s, clock, id), kinds, 4, lease_ms);
}

/**
 * One run scheduler step, then worker `id`'s claim as its loop makes it: the plan's withdrawals are withdrawn, each run
 * planRunRequests lets start is requested (request), and the bus claim takes requests until it leases a run of `kinds`
 * or none it can take is left (a request whose run moved on is acked and the next one taken, as the loop's next tick would).
 */
export async function claimNext(
  store: FactoryStore, clock: { now(): Date }, id: string, kinds: readonly RunKind[],
  o: { workers?: number; lease_ms?: number; coordination?: CoordinationSettings } = {},
): Promise<Run | null> {
  const s = store as SqlFactoryStore, workers = o.workers ?? 4;
  await requestTables(s);
  const plan = await s.planRunRequests({ workers, ...(o.coordination ? { coordination: o.coordination } : {}) });
  for (const key of plan.withdraw) await s.withdrawRunRequest(key);
  for (const { run } of plan.request) await request(s, clock, run);
  const c = claimer(s, clock, id);
  for (;;) {
    const before = await unacked(s);
    const run = await claim(c, kinds, workers, o.lease_ms);
    if (run || (await unacked(s)) === before) return run;
  }
}
/** RunRequested messages on runs.requests not acked yet. */
export const unacked = async (store: SqlFactoryStore) =>
  Number((await store.db.all(`SELECT COUNT(*) AS n FROM ${topicTables(RUNS_REQUESTS.name).messages} WHERE acked_at IS NULL`))[0]!.n);
