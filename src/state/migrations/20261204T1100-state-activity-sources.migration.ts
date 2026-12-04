// Activity sources (design 08-activity, phase 1 of 3 of local-task-tk_eae21a62-phase-2): one
// `controller_activity_sources` row per paired source. `source` is the source's name, `token_hash` the sha256 of its
// pairing token (the token itself is never stored; one source per hash), `enabled` 1 or 0, `paired_at` the store's
// time of the last pairing, `last_event_at` the store's time of its last event (null: none yet). Additive: a new
// table and its index, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_activity_sources";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    source         TEXT PRIMARY KEY,
    token_hash     TEXT NOT NULL,
    enabled        INTEGER NOT NULL,
    paired_at      TEXT NOT NULL,
    last_event_at  TEXT
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS controller_activity_sources_token ON ${TABLE} (token_hash)`);
  },
});
