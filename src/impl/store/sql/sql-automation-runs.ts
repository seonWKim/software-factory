// Pending automation runs (phase 1 of 2 of local-task-tk_a3f9780f), kept out of sql-factory-store.ts so that file
// stays within its line budget: the queue of confirmed runs over controller_automation_pending_runs. An enqueue stores
// one row per held write; a claim takes the oldest pending run with one conditional update (UPDATE … RETURNING), so two
// workers never claim the same run; a finish moves a claimed run to done or failed once, and a second finish is refused.
// The claim window (phase 1 of 3 of the tk_a3f9780f phase 2 split): a claim first finishes failed every pending run
// queued more than 30 seconds ago, in the same transaction, so a run nothing claimed never stays pending. A step record
// appends one outcome to `step_results` while the source holds the claim; a finish sets `typed_values` to NULL. An
// enqueue stores the typed values; a fail (the step browser's wait ran out) moves only a pending run to failed.

import type { Timestamp } from "../../../shared/types.js";
import type { AutomationStep } from "../../../shared/step-browser.js";
import {
  type NewPendingRun, PENDING_RUN_CLAIM_MS, PENDING_RUN_EXPIRED, type PendingRun, type PendingRunEnd, type PendingRunStatus, type PendingRunStep,
  type PendingRunStepResult,
} from "../../../interfaces/factory-store.js";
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
    step_results: r.step_results == null ? [] : (JSON.parse(String(r.step_results)) as PendingRunStepResult[]),
    values: r.typed_values == null ? [] : (JSON.parse(String(r.typed_values)) as { step: number; value: string }[]),
  };
}

/**
 * Queues held write `held_id`'s run as pending with the values typed at Confirm (NULL when none), once: a held write
 * already queued stores nothing and gives its row.
 */
export function enqueuePendingRun(db: SqlDriver, now: Timestamp, run: NewPendingRun): Promise<{ created: boolean; run: PendingRun }> {
  return db.transaction(async (tx) => {
    const created = await insertOnce(db, tx, `INSERT INTO ${TABLE} (id, held_id, steps, status, created_at, typed_values) VALUES (?, ?, ?, 'pending', ?, ?)`, [
      newId("apr"), run.held_id, JSON.stringify(run.steps), now, run.values?.length ? JSON.stringify(run.values) : null,
    ]);
    const [row] = await tx.all(`SELECT * FROM ${TABLE} WHERE held_id = ?`, [run.held_id]);
    return { created, run: rowToRun(row!) };
  });
}

/**
 * The oldest pending run queued within the claim window, claimed for `by` at `now` in one conditional update; null
 * when none is. In the same transaction, every pending run queued before the window finishes failed (PENDING_RUN_EXPIRED).
 */
export function claimPendingRun(db: SqlDriver, now: Timestamp, by: string): Promise<PendingRun | null> {
  const cutoff = new Date(Date.parse(now) - PENDING_RUN_CLAIM_MS).toISOString();
  return db.transaction(async (tx) => {
    await tx.run(`UPDATE ${TABLE} SET status = 'failed', reason = ?, finished_at = ?, typed_values = NULL WHERE status = 'pending' AND created_at < ?`, [
      PENDING_RUN_EXPIRED, now, cutoff,
    ]);
    const [row] = await tx.all(
      `UPDATE ${TABLE} SET status = 'claimed', claimed_at = ?, claimed_by = ?
         WHERE status = 'pending' AND id = (SELECT id FROM ${TABLE} WHERE status = 'pending' AND created_at >= ? ORDER BY created_at, rowid LIMIT 1)
         RETURNING *`,
      [now, by, cutoff],
    );
    return row ? rowToRun(row) : null;
  });
}

/** The run with this id, or null. */
export async function getPendingRun(db: SqlDriver, id: string): Promise<PendingRun | null> {
  const [row] = await db.all(`SELECT * FROM ${TABLE} WHERE id = ?`, [id]);
  return row ? rowToRun(row) : null;
}

/** One step's outcome appended to the run's step_results while `by` holds its claim: false when it does not. */
export function recordPendingRunStep(db: SqlDriver, s: PendingRunStep): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.all(`SELECT step_results FROM ${TABLE} WHERE id = ? AND status = 'claimed' AND claimed_by = ?`, [s.id, s.by]);
    if (!row) return false;
    const results = row.step_results == null ? [] : (JSON.parse(String(row.step_results)) as PendingRunStepResult[]);
    results.push({ step: s.step, ok: s.ok, url: s.url, reason: s.reason });
    return (await tx.run(`UPDATE ${TABLE} SET step_results = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ?`, [JSON.stringify(results), s.id, s.by])) > 0;
  });
}

/** The run's one screenshot (a JPEG data URL) stored while `by` holds its claim: false when it is not claimed by `by` or already has one. */
export async function recordPendingRunScreenshot(db: SqlDriver, id: string, by: string, screenshot: string): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET screenshot = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ? AND screenshot IS NULL`, [screenshot, id, by])) > 0;
}

/**
 * A claimed run (claimed by `end.by`, when given) moved to done or failed with its reason, once, its typed values set
 * to NULL in the same update: false when it is not claimed (finished already, unknown, or another source's).
 */
export async function finishPendingRun(db: SqlDriver, now: Timestamp, end: PendingRunEnd): Promise<boolean> {
  const by = end.by === undefined ? "" : " AND claimed_by = ?";
  const params = [end.status, end.reason, now, end.id, ...(end.by === undefined ? [] : [end.by])];
  return (await db.run(`UPDATE ${TABLE} SET status = ?, reason = ?, finished_at = ?, typed_values = NULL WHERE id = ? AND status = 'claimed'${by}`, params)) > 0;
}

/** A pending run moved to failed with its reason, once, its typed values set to NULL in the same update: false when it is not pending. */
export async function failPendingRun(db: SqlDriver, now: Timestamp, f: { id: string; reason: string }): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET status = 'failed', reason = ?, finished_at = ?, typed_values = NULL WHERE id = ? AND status = 'pending'`, [f.reason, now, f.id])) > 0;
}
