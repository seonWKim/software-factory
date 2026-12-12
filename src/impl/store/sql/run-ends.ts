// A run's end, written to the worker's outbox in the transaction that stores it (design 10-event-bus). compose injects
// the worker bus and the message builder of src/worker/run-results.ts (publishRunEndsOn), so the store imports neither
// the bus plugin nor worker code at run time.

import type { FactoryStore } from "../../../interfaces/factory-store.js";
import type { Envelope } from "../../../shared/envelope.js";
import type { SqlExecutor } from "../../../state/index.js";
import type { WorkerBus } from "../../../worker/bus.js";
import type { RunEnd } from "../../../worker/run-results.js";
import { storeSqlOrNull } from "./store-sql.js";

/** Writes one message per end to the worker's outbox in `tx`. */
type RunEndPublisher = (tx: SqlExecutor, ends: readonly RunEnd[]) => Promise<void>;

/** The key under which a SQL store holds its publisher. */
const RUN_END_PUBLISHER: unique symbol = Symbol.for("software-factory.run-end-publisher");

type Holder = { [RUN_END_PUBLISHER]?: RunEndPublisher };

/** Hands the SQL store the publisher; a store that is not a SQL store is left as it is. */
export function attachRunEndPublisher(store: FactoryStore, publisher: RunEndPublisher): void {
  if (storeSqlOrNull(store)) (store as Holder)[RUN_END_PUBLISHER] = publisher;
}

/**
 * Makes `store` write each run's end, as `message` builds it (runEndMessage), to `workerBus`'s outbox (compose), and
 * builds the bus now, before any run ends, so no end creates tables inside its transaction. Returns `workerBus`.
 */
export async function publishRunEndsOn(store: FactoryStore, workerBus: WorkerBus, message: (end: RunEnd) => Envelope): Promise<WorkerBus> {
  attachRunEndPublisher(store, async (tx, ends) => (await workerBus.bus()).publish(tx, ends.map(message)));
  await workerBus.bus().catch(() => undefined); // a failed build is tried again on the next call (WorkerBus.bus)
  return workerBus;
}

/**
 * Publishes, in `tx`, the end of each of `runIds` that has ended (succeeded, failed or cancelled), as written earlier
 * in `tx`; a run still queued or running (a requeue) has not ended and writes nothing. No publisher attached: nothing.
 */
export async function publishRunEnds(store: object, tx: SqlExecutor, runIds: readonly string[], at: string): Promise<void> {
  const publish = (store as Holder)[RUN_END_PUBLISHER];
  if (!publish || runIds.length === 0) return;
  const rows = await tx.all(
    `SELECT r.id, r.attempt, r.kind, r.work_item_id, r.status, w.project FROM worker_runs r
       LEFT JOIN controller_work_items w ON w.id = r.work_item_id
     WHERE r.id IN (${runIds.map(() => "?").join(", ")}) AND r.status IN ('succeeded', 'failed', 'cancelled')`,
    [...runIds],
  );
  const order = new Map(runIds.map((id, i) => [id, i]));
  rows.sort((a, b) => order.get(String(a.id))! - order.get(String(b.id))!);
  const ends = rows.map((r): RunEnd => ({
    run_id: String(r.id), attempt: Number(r.attempt), kind: String(r.kind), work_item_id: String(r.work_item_id),
    status: r.status as RunEnd["status"], project_id: String(r.project ?? ""), occurred_at: at,
  }));
  if (ends.length > 0) await publish(tx, ends);
}
