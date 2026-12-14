// The app in front at the last skip-list check of the computer run (design 05-computer-use): `controller_computer_runs`
// gains `front_app` (null until the run's first check), which computer.agent-active reads. Additive: one nullable
// column, no backfill, and the column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_computer_runs";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    if (!(await tableColumns(db, TABLE)).includes("front_app")) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN front_app TEXT`);
  },
});
