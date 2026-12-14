// The run scheduler's requests as a worker's bus claim reads them (design 10-event-bus, 2026-12-06). A withdrawal
// publishes nothing, so a RunRequested stays on runs.requests after its run may no longer start; the claim reads the
// controller's request row in its lease transaction and leases only a live one. The scheduler writes the rows
// (src/impl/store/sql/run-requests.ts).

import type { SqlExecutor } from "../state/index.js";

/** Whether the request of run `run_id` at `attempt` is recorded and not withdrawn. */
export async function runRequestLive(tx: SqlExecutor, r: { run_id: string; attempt: number }): Promise<boolean> {
  const rows = await tx.all(
    "SELECT run_id FROM controller_run_requests WHERE run_id = ? AND attempt = ? AND withdrawn_at IS NULL", [r.run_id, r.attempt],
  );
  return rows.length > 0;
}
