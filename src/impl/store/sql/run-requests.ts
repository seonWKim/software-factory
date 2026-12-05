// The run scheduler's requests (design 05-dependencies, run scheduler): one `controller_run_requests` row per run id
// and attempt, apart from sql-factory-store.ts so that file stays within its line budget. Every write is conditional,
// so a repeated tick or a second controller records one request per run and attempt.

import { EXTRA_SLOT_KINDS, type RunRequestKey, type RunRequestPlan } from "../../../interfaces/factory-store.js";
import type { Run, RunId, RunKind, Timestamp } from "../../../shared/types.js";
import type { SqlDriver, SqlExecutor } from "../../../state/index.js";
import { insertOnce } from "./store-steps.js";

/** A stored request; `withdrawn_at` is set once its run could no longer start. */
interface RunRequest extends RunRequestKey { withdrawn_at: Timestamp | null }

/** The slot cap (design §5): whether a run of `kind` fits with `used` slots taken; a merge check takes one slot beyond `count`. */
export function fitsSlot(used: number, count: number, kind: RunKind): boolean {
  return used < count || (count > 0 && used === count && EXTRA_SLOT_KINDS.includes(kind));
}

/** The requests of runs still queued at the requested attempt, withdrawn ones included: the ones a tick decides on. */
export async function listRunRequests(tx: SqlExecutor): Promise<RunRequest[]> {
  const rows = await tx.all(
    `SELECT q.run_id, q.attempt, q.withdrawn_at FROM controller_run_requests q
     JOIN worker_runs r ON r.id = q.run_id AND r.status = 'queued' AND r.attempt = q.attempt`,
  );
  return rows.map((r) => ({ run_id: r.run_id as RunId, attempt: Number(r.attempt), withdrawn_at: (r.withdrawn_at as Timestamp | null) ?? null }));
}

/**
 * A tick's plan: `startable` are the queued runs that may start, in claim order, before the cap. A live request whose
 * run is no longer startable is withdrawn; the others count toward the cap with the `running` runs. Then each startable
 * run with no live request is requested while it fits the cap (`workers`).
 */
export function planRequests(startable: readonly Run[], running: number, stored: readonly RunRequest[], workers: number): RunRequestPlan {
  const key = (r: RunRequestKey) => `${r.run_id}:${r.attempt}`;
  const may = new Set(startable.map((run) => key({ run_id: run.id, attempt: run.attempt })));
  const rows = new Map(stored.map((q) => [key(q), q]));
  const plan: RunRequestPlan = { request: [], withdraw: [] };
  let used = running;
  for (const q of stored) {
    if (q.withdrawn_at !== null) continue;
    if (may.has(key(q))) used++;
    else plan.withdraw.push({ run_id: q.run_id, attempt: q.attempt });
  }
  for (const run of startable) {
    const row = rows.get(key({ run_id: run.id, attempt: run.attempt }));
    if ((row && row.withdrawn_at === null) || !fitsSlot(used, workers, run.kind)) continue;
    used++;
    plan.request.push({ run, withdrawn_at: row?.withdrawn_at ?? null });
  }
  return plan;
}

/** Records the request once (a conditional insert), or brings a withdrawn one back. True: this call recorded it. */
export async function recordRunRequest(db: SqlDriver, r: RunRequestKey, now: Timestamp): Promise<boolean> {
  return db.transaction(async (tx) =>
    (await insertOnce(db, tx, "INSERT INTO controller_run_requests (run_id, attempt, requested_at) VALUES (?, ?, ?)", [r.run_id, r.attempt, now])) ||
    (await tx.run(
      "UPDATE controller_run_requests SET requested_at = ?, withdrawn_at = NULL WHERE run_id = ? AND attempt = ? AND withdrawn_at IS NOT NULL",
      [now, r.run_id, r.attempt],
    )) === 1);
}

/** Marks the request withdrawn, so it no longer counts toward the cap. True: this call withdrew it. */
export async function withdrawRunRequest(db: SqlDriver, r: RunRequestKey, now: Timestamp): Promise<boolean> {
  return (await db.run(
    "UPDATE controller_run_requests SET withdrawn_at = ? WHERE run_id = ? AND attempt = ? AND withdrawn_at IS NULL",
    [now, r.run_id, r.attempt],
  )) === 1;
}
