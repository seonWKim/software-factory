// Pending automation runs (phase 1 of 2 of local-task-tk_a3f9780f), kept out of sql-factory-store.ts so that file
// stays within its line budget: the queue of confirmed runs over controller_automation_pending_runs. An enqueue stores
// one row per held write; a claim takes the oldest pending run with one conditional update (UPDATE … RETURNING), so two
// workers never claim the same run; a finish moves a claimed run to done or failed once, and a second finish is refused.

import type { Timestamp } from "../../../core/types.js";
import type { AutomationStep } from "../../../interfaces/step-browser.js";
import type { NewPendingRun, PendingRun, PendingRunEnd, PendingRunStatus } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver } from "../../../state/index.js";
import { newId } from "./rows.js";
import { insertOnce } from "./store-steps.js";

const TABLE = "controller_automation_pending_runs";

function rowToRun(r: Row): PendingRun {
  const opt = (v: unknown) => (v == null ? null : String(v));
  return {
    id: String(r.id), held_id: String(r.held_id), steps: JSON.parse(String(r.steps)) as AutomationStep[], status: String(r.status) as PendingRunStatus,
    reason: opt(r.reason), created_at: String(r.created_at) as Timestamp, claimed_at: opt(r.claimed_at) as Timestamp | null,
    claimed_by: opt(r.claimed_by), finished_at: opt(r.finished_at) as Timestamp | null,
  };
}

/** Queues held write `held_id`'s run as pending, once: a held write already queued stores nothing and gives its row. */
export function enqueuePendingRun(db: SqlDriver, now: Timestamp, run: NewPendingRun): Promise<{ created: boolean; run: PendingRun }> {
  return db.transaction(async (tx) => {
    const created = await insertOnce(db, tx, `INSERT INTO ${TABLE} (id, held_id, steps, status, created_at) VALUES (?, ?, ?, 'pending', ?)`, [
      newId("apr"), run.held_id, JSON.stringify(run.steps), now,
    ]);
    const [row] = await tx.all(`SELECT * FROM ${TABLE} WHERE held_id = ?`, [run.held_id]);
    return { created, run: rowToRun(row!) };
  });
}

/** The oldest pending run, claimed for `by` at `now` in one conditional update; null when none is pending. */
export async function claimPendingRun(db: SqlDriver, now: Timestamp, by: string): Promise<PendingRun | null> {
  const [row] = await db.all(
    `UPDATE ${TABLE} SET status = 'claimed', claimed_at = ?, claimed_by = ?
       WHERE status = 'pending' AND id = (SELECT id FROM ${TABLE} WHERE status = 'pending' ORDER BY created_at, rowid LIMIT 1)
       RETURNING *`,
    [now, by],
  );
  return row ? rowToRun(row) : null;
}

/** A claimed run moved to done or failed with its reason, once: false when it is not claimed (finished already, or unknown). */
export async function finishPendingRun(db: SqlDriver, now: Timestamp, end: PendingRunEnd): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET status = ?, reason = ?, finished_at = ? WHERE id = ? AND status = 'claimed'`, [end.status, end.reason, now, end.id])) > 0;
}
