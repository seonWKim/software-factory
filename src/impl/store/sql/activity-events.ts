// Activity events (design 08-activity), kept out of sql-factory-store.ts so that file stays within its line budget:
// one controller_activity_events row per event an ActivitySource posted and the skip and allow lists let through.
// An add stores each event once (the unique key on source, at, host, url); the retention pass deletes old ones in
// bounded batches, keyed by `at`. Paired sources: one controller_activity_sources row per source, keeping only the
// hash of its pairing token. An event's kind and duration_ms are stored when the source sent them, else null.

import type { Timestamp } from "../../../shared/types.js";
import type { ActivityEvent, ActivityKind, NewActivityEvent, PairedActivitySource } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { placeholders } from "./retention.js";
import { insertOnce } from "./store-steps.js";

const TABLE = "controller_activity_events";
const SOURCES = "controller_activity_sources";

/** Stores each event not stored yet, in one transaction; returns how many it stored. */
export function addActivityEvents(db: SqlDriver, now: Timestamp, events: readonly NewActivityEvent[]): Promise<number> {
  if (events.length === 0) return Promise.resolve(0);
  return db.transaction(async (tx) => {
    let stored = 0;
    for (const e of events) {
      const values = [e.source, e.host, e.url, e.title, e.at, now, e.kind ?? null, e.duration_ms ?? null];
      if (await insertOnce(db, tx, `INSERT INTO ${TABLE} (source, host, url, title, at, recorded_at, kind, duration_ms) VALUES (${placeholders(values.length)})`, values)) stored++;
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

/** Pairs `source` (enabled, paired at `now`), replacing any token hash it had; returns the paired source. */
export function pairActivitySource(db: SqlDriver, now: Timestamp, source: string, token_hash: string): Promise<PairedActivitySource> {
  return db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO ${SOURCES} (source, token_hash, enabled, paired_at, last_event_at) VALUES (?, ?, 1, ?, NULL) ` +
        "ON CONFLICT (source) DO UPDATE SET token_hash = excluded.token_hash, enabled = 1, paired_at = excluded.paired_at",
      [source, token_hash, now],
    );
    const [row] = await tx.all(`SELECT * FROM ${SOURCES} WHERE source = ?`, [source]);
    return rowToSource(row!);
  });
}

/** The source paired with this token hash, enabled or not (the caller checks `enabled`); null when none. */
export async function findActivitySourceByTokenHash(db: SqlDriver, token_hash: string): Promise<PairedActivitySource | null> {
  const [row] = await db.all(`SELECT * FROM ${SOURCES} WHERE token_hash = ?`, [token_hash]);
  return row ? rowToSource(row) : null;
}

/** False when no source has this name. */
export async function setActivitySourceEnabled(db: SqlDriver, source: string, enabled: boolean): Promise<boolean> {
  return (await db.run(`UPDATE ${SOURCES} SET enabled = ? WHERE source = ?`, [enabled ? 1 : 0, source])) > 0;
}

/** Every paired source, by name. */
export async function listActivitySources(db: SqlDriver): Promise<PairedActivitySource[]> {
  return (await db.all(`SELECT * FROM ${SOURCES} ORDER BY source`)).map(rowToSource);
}

/** Sets the source's last event to `now`; false when no source has this name. */
export async function markActivitySourceEvent(db: SqlDriver, now: Timestamp, source: string): Promise<boolean> {
  return (await db.run(`UPDATE ${SOURCES} SET last_event_at = ? WHERE source = ?`, [now, source])) > 0;
}

function rowToSource(r: Row): PairedActivitySource {
  return {
    source: String(r.source), enabled: Number(r.enabled) === 1, paired_at: String(r.paired_at) as Timestamp,
    last_event_at: r.last_event_at == null ? null : (String(r.last_event_at) as Timestamp),
  };
}

function rowToEvent(r: Row): ActivityEvent {
  return {
    seq: Number(r.seq), source: String(r.source), host: String(r.host), url: String(r.url), title: String(r.title),
    at: String(r.at) as Timestamp, recorded_at: String(r.recorded_at) as Timestamp,
    ...(r.kind == null ? {} : { kind: String(r.kind) as ActivityKind }),
    ...(r.duration_ms == null ? {} : { duration_ms: Number(r.duration_ms) }),
  };
}
