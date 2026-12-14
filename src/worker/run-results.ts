// How a run's end is announced on runs.results (RFC 0015 §5.5; design 10-event-bus): the store writes these messages
// to worker_outbox in the transaction that stores the end, and the worker's own relay (WorkerBus) publishes them.
// The idempotency key is the run id and attempt, so one attempt's end is one message.

import type { Envelope } from "../shared/envelope.js";
import { envelope } from "../shared/envelope.js";
import { RUN_COMPLETED, RUN_FAILED } from "./topics/runs-results.topic.js";

/** The producer of every run-end message. */
const PRODUCER = "worker";

/** A run that has just ended, as the store knows it. */
export interface RunEnd {
  readonly run_id: string;
  readonly attempt: number;
  readonly kind: string;
  readonly work_item_id: string;
  readonly status: "succeeded" | "failed" | "cancelled";
  readonly project_id: string;
  readonly occurred_at: string;
}

/** RunCompleted for a succeeded run, RunFailed for a failed or cancelled one. */
export function runEndMessage(end: RunEnd): Envelope {
  return envelope(
    {
      type: end.status === "succeeded" ? RUN_COMPLETED : RUN_FAILED,
      subject: end.work_item_id,
      idempotency_key: `${end.run_id}:${end.attempt}`,
      idempotency_key_ttl_ms: null,
      payload: { run_id: end.run_id, attempt: end.attempt, kind: end.kind, work_item_id: end.work_item_id, status: end.status },
    },
    { id: null, correlation_id: end.run_id, project_id: end.project_id, passport_id: null, occurred_at: end.occurred_at },
    PRODUCER,
  );
}
