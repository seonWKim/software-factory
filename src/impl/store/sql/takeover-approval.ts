import type { Row, SqlExecutor } from "../../../state/index.js";
import { placeholders } from "./retention.js";

/** The latest claim decision `/approve` recorded for one of these queued runs, if any (05-interactive-sessions, 2026-12-13). */
export async function approvedDecision(tx: SqlExecutor, queuedRunIds: string[]): Promise<Row | undefined> {
  if (queuedRunIds.length === 0) return undefined;
  return (await tx.all(`SELECT * FROM controller_claim_decisions WHERE approved_by IS NOT NULL AND run_id IN (${placeholders(queuedRunIds.length)}) ORDER BY at DESC`, queuedRunIds))[0];
}

/** The approval carries over: the interactive run's claim decision is the approved run's, `approved` by the starting owner. */
export async function carryApproval(tx: SqlExecutor, approved: Row, runId: string, owner: string, at: string): Promise<void> {
  await tx.run(
    `INSERT INTO controller_claim_decisions (run_id, work_item_id, decision, holder_work_item_id, holder_ref, holder_kind, shared, cost, threshold, fallback, held_since, approved_by, at)
     SELECT ?, work_item_id, 'approved', holder_work_item_id, holder_ref, holder_kind, shared, cost, threshold, fallback, held_since, ?, ? FROM controller_claim_decisions WHERE run_id = ?`,
    [runId, owner, at, approved.run_id as string],
  );
}
