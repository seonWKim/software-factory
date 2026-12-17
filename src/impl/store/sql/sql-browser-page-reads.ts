// Page reads (phase 1 of 2 of local-1e90eeb9, design 05-browser): the queue over controller_browser_page_reads, beside
// the automation run queue (sql-automation-runs.ts). An enqueue stores one job per request id; a claim takes the oldest
// pending job queued within the window with one conditional update (UPDATE … RETURNING) and, in the same transaction,
// fails every older pending job; an answer or a fail changes only a job still claimed by the same source.

import type { Timestamp } from "../../../shared/types.js";
import { PAGE_READ_CLAIM_MS, PAGE_READ_EXPIRED, type ClaimedPageRead, type PageRead, type PageReadStatus } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver } from "../../../state/index.js";
import { insertOnce } from "./store-steps.js";

const TABLE = "controller_browser_page_reads";

function rowToRead(r: Row): PageRead {
  const opt = (v: unknown) => (v == null ? null : String(v));
  return {
    id: String(r.request_id), url: String(r.url), status: String(r.status) as PageReadStatus, queued_at: String(r.queued_at) as Timestamp,
    claimed_at: opt(r.claimed_at) as Timestamp | null, claimed_by: opt(r.claimed_by), finished_at: opt(r.finished_at) as Timestamp | null,
    answer: opt(r.answer), reason: opt(r.reason),
  };
}

/** Queues `url` as pending under `requestId`, once: a request already queued stores nothing. */
export async function enqueuePageRead(db: SqlDriver, now: Timestamp, requestId: string, url: string): Promise<void> {
  await db.transaction(async (tx) => {
    await insertOnce(db, tx, `INSERT INTO ${TABLE} (request_id, url, status, queued_at) VALUES (?, ?, 'pending', ?)`, [requestId, url, now]);
  });
}

/** The oldest pending job queued within the window, claimed for `by`; null when none. Older pending jobs fail PAGE_READ_EXPIRED. */
export function claimPageRead(db: SqlDriver, now: Timestamp, by: string): Promise<ClaimedPageRead | null> {
  const cutoff = new Date(Date.parse(now) - PAGE_READ_CLAIM_MS).toISOString();
  return db.transaction(async (tx) => {
    await tx.run(`UPDATE ${TABLE} SET status = 'failed', reason = ?, finished_at = ? WHERE status = 'pending' AND queued_at < ?`, [PAGE_READ_EXPIRED, now, cutoff]);
    const [row] = await tx.all(
      `UPDATE ${TABLE} SET status = 'claimed', claimed_at = ?, claimed_by = ?
         WHERE status = 'pending' AND request_id = (SELECT request_id FROM ${TABLE} WHERE status = 'pending' AND queued_at >= ? ORDER BY queued_at, rowid LIMIT 1)
         RETURNING *`,
      [now, by, cutoff],
    );
    return row ? { id: String(row.request_id), url: String(row.url), queued_at: String(row.queued_at) as Timestamp } : null;
  });
}

/** The job with this request id, or null. */
export async function getPageRead(db: SqlDriver, id: string): Promise<PageRead | null> {
  const [row] = await db.all(`SELECT * FROM ${TABLE} WHERE request_id = ?`, [id]);
  return row ? rowToRead(row) : null;
}

/** Answers the job while `by` holds its claim: false when it does not. */
export async function answerPageRead(db: SqlDriver, now: Timestamp, id: string, by: string, answer: string): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET status = 'answered', answer = ?, finished_at = ? WHERE request_id = ? AND status = 'claimed' AND claimed_by = ?`, [answer, now, id, by])) > 0;
}

/** Fails the job with `reason` while `by` holds its claim: false when it does not. */
export async function failPageRead(db: SqlDriver, now: Timestamp, id: string, by: string, reason: string): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET status = 'failed', reason = ?, finished_at = ? WHERE request_id = ? AND status = 'claimed' AND claimed_by = ?`, [reason, now, id, by])) > 0;
}
