// Activity event kind and duration (design 08-activity, phase 2 of 2 of local-task-tk_08b00657):
// `controller_activity_events` gains `kind` (visit, focus or close; null when the source sent none) and `duration_ms`
// (the time spent, a non-negative integer of milliseconds; null when the source sent none), which the daily
// suggestions read for time spent. Additive: two nullable columns, no backfill (a stored event has neither), and the
// column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_activity_events";

const COLUMNS: readonly (readonly [column: string, type: string])[] = [
  ["kind", "TEXT"],
  ["duration_ms", "INTEGER"],
];

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    for (const [column, type] of COLUMNS) {
      if (!(await tableColumns(db, TABLE)).includes(column)) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN ${column} ${type}`);
    }
  },
});
