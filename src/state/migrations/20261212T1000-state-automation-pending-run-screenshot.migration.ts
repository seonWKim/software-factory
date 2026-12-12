// Pending run screenshot (phase 3 of 3 of local-task-tk_a3f9780f phase 2, design 08-schedules-actions):
// `controller_automation_pending_runs` gains `screenshot` (TEXT, the one JPEG data URL of the run's tab the claiming
// source posts when every step succeeded). Additive: one nullable TEXT column, no backfill. The column check makes a
// rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_automation_pending_runs";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if (!(await tableColumns(db, TABLE)).includes("screenshot")) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN screenshot TEXT`);
  },
});
