// A run's end, written to the worker's outbox in the transaction that stores it (design 10-event-bus). compose injects
// the publisher (attachRunEndPublisher), so the store imports no bus plugin; the message is built by src/worker/run-results.ts.

import type { FactoryStore } from "../../../interfaces/factory-store.js";
import type { SqlExecutor } from "../../../state/index.js";
import { storeSqlOrNull } from "./store-sql.js";

/** A run that has just ended (the shape src/worker/run-results.ts builds its message from). */
export interface RunEnd {
  readonly run_id: string;
  readonly attempt: number;
  readonly kind: string;
  readonly work_item_id: string;
  readonly status: "succeeded" | "failed" | "cancelled";
  readonly project_id: string;
  readonly occurred_at: string;
}

/** Writes one message per end to the worker's outbox in `tx`. */
export type RunEndPublisher = (tx: SqlExecutor, ends: readonly RunEnd[]) => Promise<void>;

/** The key under which a SQL store holds its publisher. */
export const RUN_END_PUBLISHER: unique symbol = Symbol.for("software-factory.run-end-publisher");

/** Hands the SQL store the publisher (compose); a store that is not a SQL store is left as it is. */
export function attachRunEndPublisher(store: FactoryStore, publisher: RunEndPublisher): void {
  if (storeSqlOrNull(store)) (store as { [RUN_END_PUBLISHER]?: RunEndPublisher })[RUN_END_PUBLISHER] = publisher;
}

/** The end of `run` (a worker_runs row or a Run) with `status`, in the project of its work `item`. */
export function runEnd(item: { project: string } | null, run: object, status: RunEnd["status"], at: string): RunEnd {
  const r = run as Record<string, unknown>;
  return { run_id: String(r.id), attempt: Number(r.attempt), kind: String(r.kind), work_item_id: String(r.work_item_id), status, project_id: item?.project ?? "", occurred_at: at };
}
