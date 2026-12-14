// Stop check results (design 04-pre-push-gates): the store methods of StopCheckResultStore over
// worker_stop_check_results (src/worker/migrations/20261211T1417-worker-stop-check-results), kept out of
// sql-factory-store.ts for its line budget. One row per work item, head commit and check list hash; the first
// finished result wins, so workers sharing the store never keep two. Store data only.

import type { StopCheckKey, StopCheckResult, StopCheckResultStore } from "../../../shared/agent-runner.js";
import type { SqlDriver } from "../../../state/index.js";

/** The stored result of the key; null when none is stored. */
export async function getStopCheckResult(db: SqlDriver, k: StopCheckKey): Promise<StopCheckResult | null> {
  const [r] = await db.all(
    "SELECT passed, failed_check, reason FROM worker_stop_check_results WHERE work_item_id = ? AND head_sha = ? AND checks = ?",
    [k.work_item_id, k.head_sha, k.checks],
  );
  if (!r) return null;
  return Number(r.passed) === 1 ? { passed: true } : { passed: false, check: String(r.failed_check ?? ""), reason: String(r.reason ?? "") };
}

/** Inserts the result unless its key is stored already (false: nothing written). */
export async function recordStopCheckResult(db: SqlDriver, r: Parameters<StopCheckResultStore["recordStopCheckResult"]>[0], at: string): Promise<boolean> {
  const failed = r.result.passed ? null : r.result;
  const n = await db.run(
    `INSERT INTO worker_stop_check_results (work_item_id, head_sha, checks, passed, failed_check, reason, run_id, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [r.work_item_id, r.head_sha, r.checks, failed ? 0 : 1, failed?.check ?? null, failed?.reason ?? null, r.run_id, at],
  );
  return n > 0;
}
