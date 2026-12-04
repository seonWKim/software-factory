// Activity events (design 08-activity, phase 1 of 2 of local-task-tk_eae21a62): one `controller_activity_events` row
// per event an ActivitySource posted and the skip and allow lists let through. `source` is the plugin name, `host` the
// lower-case host the event was on, `url` and `title` what the source saw ('' when none), `at` when it happened (ISO,
// what retention reads), `recorded_at` the store's time. One row per (source, at, host, url), so a post sent twice
// stores once. Additive: a new table and its indexes, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_activity_events";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    source       TEXT NOT NULL,
    host         TEXT NOT NULL,
    url          TEXT NOT NULL,
    title        TEXT NOT NULL,
    at           TEXT NOT NULL,
    recorded_at  TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS controller_activity_events_once ON ${TABLE} (source, at, host, url)`);
    await db.run(`CREATE INDEX IF NOT EXISTS controller_activity_events_at ON ${TABLE} (at)`);
  },
});
