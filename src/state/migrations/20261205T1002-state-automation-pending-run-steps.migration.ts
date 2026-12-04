// Pending run steps and typed values (phase 1 of 3 of local-task-tk_a3f9780f phase 2, design 08-schedules-actions):
// `controller_automation_pending_runs` gains `typed_values` (JSON text, the values the owner typed at Confirm, set to
// NULL when the run finishes) and `step_results` (a JSON array of {step, ok, url, reason}, one per step the claiming
// source reported). Additive: two nullable TEXT columns, no backfill (a run queued before reads NULL for both). The
// column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_automation_pending_runs";
const COLUMNS = ["typed_values", "step_results"] as const;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    const have = await tableColumns(db, TABLE);
    for (const column of COLUMNS) if (!have.includes(column)) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN ${column} TEXT`);
  },
});
