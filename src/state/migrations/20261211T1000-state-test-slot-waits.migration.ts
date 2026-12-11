// Stored test slot waits (design 04-pre-push-tests): `worker_test_slots` gains the nullable `waiting_since` (the first
// poll of a run's wait, kept across re-records of its `waiting:<run id>` row), and `worker_test_slot_waits` takes one
// row per wait that ended in a grant or a release: the run, its kind, the ms it waited and when the wait ended.
// Additive: a column and a new table, no backfill (a wait before this ran left no record); the column check and
// IF NOT EXISTS make a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const SLOTS = "worker_test_slots";
const WAITS = "worker_test_slot_waits";

const CREATE = `CREATE TABLE IF NOT EXISTS ${WAITS} (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    waited_ms  INTEGER NOT NULL,
    ended_at   TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [SLOTS, WAITS],
  async up(db) {
    if (!(await tableColumns(db, SLOTS)).includes("waiting_since")) await db.run(`ALTER TABLE ${SLOTS} ADD COLUMN waiting_since TEXT`);
    await db.run(CREATE);
  },
});
