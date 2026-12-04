// Flow steps (design 08-activity, phase 1 of 3 of local-task-tk_b2536a3e): one `controller_flow_steps` row per step a
// paired source posted on an opted-in host (activity.steps_hosts). Only what the step rule keeps: the page `url`, when
// it happened (`at`, ISO, what retention reads), the `action` (click, input, submit or select), the control's `role`
// and `name` (at most 80 characters) and the step's `step_order` on the page, with the posting `source` and the store's
// `recorded_at`. Never the text typed into an input. One row per (source, at, step_order), so a post sent twice stores
// once. Additive: a new table and its indexes, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_flow_steps";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    source       TEXT NOT NULL,
    url          TEXT NOT NULL,
    at           TEXT NOT NULL,
    action       TEXT NOT NULL,
    role         TEXT NOT NULL,
    name         TEXT NOT NULL,
    step_order   INTEGER NOT NULL,
    recorded_at  TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS controller_flow_steps_once ON ${TABLE} (source, at, step_order)`);
    await db.run(`CREATE INDEX IF NOT EXISTS controller_flow_steps_at ON ${TABLE} (at)`);
  },
});
