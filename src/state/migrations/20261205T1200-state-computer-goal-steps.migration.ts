// The steps of each computer goal run (design 05-computer-use, goal runs; owner feedback 2026-12-05: "what the
// computer use is doing should be printed out in the chat"): one `controller_computer_goal_steps` row per step that
// ran, written by the run right after the step's action, append-only. Each row holds the run (`run_id`, `cg_<held
// write id>`), the step number, the action in plain words (`words`, already free of text the model marked sensitive),
// the screenshot the model saw at that step after the egress scan (PNG base64 with its size; empty when none) and when
// it ran (`at`, ISO, the store's Clock). One row per (run_id, step), so a step written twice stores once. Additive: a
// new table and its index, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_computer_goal_steps";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    seq     INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id  TEXT NOT NULL,
    step    INTEGER NOT NULL,
    words   TEXT NOT NULL,
    image   TEXT,
    width   INTEGER,
    height  INTEGER,
    at      TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS controller_computer_goal_steps_once ON ${TABLE} (run_id, step)`);
  },
});
