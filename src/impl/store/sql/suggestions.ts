// Suggestions (phase 1 of 3 of local-task-tk_022dfa9e): the SuggestionStore methods over controller_suggestions
// (src/state/migrations/20261204T1200-state-controller-suggestions), kept out of sql-factory-store.ts so that file
// stays within its line budget. An insert stores a new suggestion; the list is newest first; the owner's answer is one
// conditional update that applies only while the suggestion is new, so a second answer changes nothing.

import type { Timestamp, UserId } from "../../../shared/types.js";
import type { NewSuggestion, Suggestion, SuggestionAnswer, SuggestionStore } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { newId } from "./rows.js";

const TABLE = "controller_suggestions";
const STATE_OF: Readonly<Record<SuggestionAnswer, Suggestion["state"]>> = { accept: "accepted", dismiss: "dismissed" };

/** Stores `s` as a new suggestion at `now`; returns it. */
export async function insertSuggestion(db: SqlExecutor, now: Timestamp, s: NewSuggestion): Promise<Suggestion> {
  const row: Suggestion = { id: newId("sg"), ...s, created_at: now, state: "new", answer_reason: null, answered_at: null, answered_by: null };
  await db.run(
    `INSERT INTO ${TABLE} (id, kind, title, body, evidence, proposed_action, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'new')`,
    [row.id, row.kind, row.title, row.body, row.evidence, row.proposed_action, now],
  );
  return row;
}

/** The newest `limit` suggestions first (insertion order breaks a tie of times). Read-only. */
export async function listSuggestions(db: SqlExecutor, limit: number): Promise<Suggestion[]> {
  const rows = await db.all(`SELECT * FROM ${TABLE} ORDER BY created_at DESC, rowid DESC LIMIT ?`, [Math.max(0, Math.floor(limit))]);
  return rows.map(rowToSuggestion);
}

/** The suggestion `id`, or null for an unknown id. Read-only. */
export async function getSuggestion(db: SqlExecutor, id: string): Promise<Suggestion | null> {
  const [row] = await db.all(`SELECT * FROM ${TABLE} WHERE id = ?`, [id]);
  return row ? rowToSuggestion(row) : null;
}

/** `to` at `now`, applied only while the suggestion is new; then the stored suggestion, or null for an unknown id. */
function moveOutOfNew(db: SqlDriver, now: Timestamp, to: Suggestion["state"], a: { id: string; reason: string | null; by: UserId }): ReturnType<SuggestionStore["answerSuggestion"]> {
  return db.transaction(async (tx) => {
    const changed = await tx.run(
      `UPDATE ${TABLE} SET state = ?, answer_reason = ?, answered_at = ?, answered_by = ? WHERE id = ? AND state = 'new'`,
      [to, a.reason, now, a.by, a.id],
    );
    const [row] = await tx.all(`SELECT * FROM ${TABLE} WHERE id = ?`, [a.id]);
    return row ? { answered: changed > 0, suggestion: rowToSuggestion(row) } : null;
  });
}

/** The owner's answer at `now`, applied only while the suggestion is new; then the stored suggestion, or null for an unknown id. */
export const answerSuggestion = (db: SqlDriver, now: Timestamp, a: Parameters<SuggestionStore["answerSuggestion"]>[0]): ReturnType<SuggestionStore["answerSuggestion"]> =>
  moveOutOfNew(db, now, STATE_OF[a.answer], a);

/** The one conditional update new → became at `now`, after the thing the accepted suggestion names was made. */
export const becameSuggestion = (db: SqlDriver, now: Timestamp, a: Parameters<SuggestionStore["becameSuggestion"]>[0]): ReturnType<SuggestionStore["becameSuggestion"]> =>
  moveOutOfNew(db, now, "became", a);

const orNull = (v: unknown): string | null => (v == null ? null : String(v));

function rowToSuggestion(r: Row): Suggestion {
  return {
    id: String(r.id), kind: String(r.kind) as Suggestion["kind"], title: String(r.title), body: String(r.body), evidence: String(r.evidence),
    proposed_action: String(r.proposed_action), created_at: String(r.created_at) as Timestamp, state: String(r.state) as Suggestion["state"],
    answer_reason: orNull(r.answer_reason), answered_at: orNull(r.answered_at) as Timestamp | null, answered_by: orNull(r.answered_by) as UserId | null,
  };
}
