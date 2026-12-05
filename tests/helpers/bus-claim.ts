import { SqlBus, ensureTopicTables, topicTables } from "../../src/bus/index.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import { envelope } from "../../src/shared/envelope.js";
import { tickAt } from "../../src/shared/ticks/tick-generator.js";
import type { Run, RunKind, WorkItemId, WorkerId } from "../../src/shared/types.js";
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

/** RunRequested for `run` as the run scheduler publishes it: its request row, then through controller_outbox and the relay. */
export async function request(store: SqlFactoryStore, clock: FakeClock, run: Run): Promise<void> {
  const db = store.db;
  await store.recordRunRequest({ run_id: run.id, attempt: run.attempt });
  await ensureTopicTables({ dialect: db.dialect.name, all: (s, p) => db.all(s, p), run: (s, p) => db.run(s, p) }, [RUNS_REQUESTS]); // as the controller role does at start
  const bus = new SqlBus().component({ db, component: "controller", topics: [RUNS_REQUESTS], consumerId: "controller" });
  const at = clock.now().toISOString();
  const m = envelope({
    type: RUN_REQUESTED, subject: run.id, idempotency_key: `run-requested:${run.id}:${run.attempt}`, idempotency_key_ttl_ms: null,
    payload: { run_id: run.id, attempt: run.attempt, kind: run.kind, work_item_id: run.work_item_id, requires: requiresOf(run) },
  }, { id: "cause", correlation_id: "cause", project_id: "test", passport_id: null, occurred_at: at }, "controller");
  await store.db.transaction((tx) => bus.publish(tx, [m]));
  await bus.relay(tickAt("relay", 1, clock.now().getTime()));
}

export const claimer = (store: SqlFactoryStore, clock: FakeClock, id: string) =>
  new BusClaim({ db: store.db, id: id as WorkerId, clock, getRun: (r) => store.getRun(r) });
export const claim = (c: BusClaim, kinds: RunKind[] = ALL, workers = 4) => c.claim({ kinds, lease_ms: LEASE, workers });
/** RunRequested messages on runs.requests not acked yet. */
export const unacked = async (store: SqlFactoryStore) =>
  Number((await store.db.all(`SELECT COUNT(*) AS n FROM ${topicTables(RUNS_REQUESTS.name).messages} WHERE acked_at IS NULL`))[0]!.n);
