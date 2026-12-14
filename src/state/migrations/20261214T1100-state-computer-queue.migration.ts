// The desktop's FIFO queue (design 05-computer-use, phase 1 of 2 of local-task-tk_875bbcfb): one
// `controller_computer_queue` row per confirmed computer run that found the desktop busy. Each row holds the run
// (`run_id`), its kind (`run`: a list of actions; `goal`: a goal run), its request as JSON with its caps (the actions,
// or the goal with its step and time caps and who confirmed it), the held write a goal run starts from (`held_id`,
// null for a run), when it was queued (`queued_at`, ISO, the store's Clock) and its place in line (`seq`, set on
// insert, one more than the last). The controller's poll starts the head row when the slot is free and deletes it in
// the same transaction as the slot claim. Additive: a new table and its index, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_computer_queue";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    run_id     TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    request    TEXT NOT NULL,
    held_id    TEXT,
    queued_at  TEXT NOT NULL,
    seq        INTEGER NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE INDEX IF NOT EXISTS controller_computer_queue_seq ON ${TABLE} (seq)`);
  },
});
