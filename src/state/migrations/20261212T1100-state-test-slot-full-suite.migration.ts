// The full run on main as a waiter (design 04-pre-push-tests): `worker_test_slots` gains `full_suite` (1 on the waiting
// row of a full run on main, else 0), so its wait is not read as a merge check's, which holds back every other run.
// Additive: one column with default 0, no backfill; the column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "worker_test_slots";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if (!(await tableColumns(db, TABLE)).includes("full_suite")) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN full_suite INTEGER NOT NULL DEFAULT 0`);
  },
});
