// Activity events (design 08-activity), kept out of sql-factory-store.ts so that file stays within its line budget:
// one controller_activity_events row per event an ActivitySource posted and the skip and allow lists let through.
// An add stores each event once (the unique key on source, at, host, url); the retention pass deletes old ones in
// bounded batches, keyed by `at`.

import type { Timestamp } from "../../../core/types.js";
import type { ActivityEvent, NewActivityEvent } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { placeholders } from "./retention.js";
import { insertOnce } from "./store-steps.js";

const TABLE = "controller_activity_events";

/** Stores each event not stored yet, in one transaction; returns how many it stored. */
export function addActivityEvents(db: SqlDriver, now: Timestamp, events: readonly NewActivityEvent[]): Promise<number> {
  if (events.length === 0) return Promise.resolve(0);
  return db.transaction(async (tx) => {
    let stored = 0;
    for (const e of events) {
      const values = [e.source, e.host, e.url, e.title, e.at, now];
      if (await insertOnce(db, tx, `INSERT INTO ${TABLE} (source, host, url, title, at, recorded_at) VALUES (${placeholders(values.length)})`, values)) stored++;
    }
    return stored;
  });
}

/** The newest `limit` events, newest first (by `at`, then by insertion). */
export async function listActivityEvents(db: SqlDriver, limit: number): Promise<ActivityEvent[]> {
  const rows = await db.all(`SELECT * FROM ${TABLE} ORDER BY at DESC, seq DESC LIMIT ?`, [Math.max(0, Math.floor(limit))]);
  return rows.map(rowToEvent);
}

/** Deletes every event; returns how many. */
export function clearActivityEvents(db: SqlDriver): Promise<number> {
  return db.transaction((tx) => tx.run(`DELETE FROM ${TABLE}`));
}

/** One retention batch: at most `limit` events that happened before `before`, by key (SQLite has no DELETE ... LIMIT). */
export async function pruneActivityEvents(tx: SqlExecutor, before: Timestamp, limit: number): Promise<Record<string, number>> {
  const keys = (await tx.all(`SELECT seq FROM ${TABLE} WHERE at < ? ORDER BY seq LIMIT ?`, [before, limit])).map((r) => Number(r.seq));
  const n = keys.length === 0 ? 0 : await tx.run(`DELETE FROM ${TABLE} WHERE at < ? AND seq IN (${placeholders(keys.length)})`, [before, ...keys]);
  return { [TABLE]: n };
}

function rowToEvent(r: Row): ActivityEvent {
  return {
    seq: Number(r.seq), source: String(r.source), host: String(r.host), url: String(r.url), title: String(r.title),
    at: String(r.at) as Timestamp, recorded_at: String(r.recorded_at) as Timestamp,
  };
}
