// The front app of the computer run in progress (design 05-computer-use, the agent tab group; owner request
// 2026-12-05): `controller_computer_runs` gains `front_app`, the name of the app in front that the run saw at its last
// skip-list check (NULL before its first check). computer.agent-active publishes the run to the Chrome extension only
// while it is Google Chrome. Additive: one nullable TEXT column, no backfill. The column check makes a rerun change
// nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_computer_runs";
const COLUMN = "front_app";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if (!(await tableColumns(db, TABLE)).includes(COLUMN)) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} TEXT`);
  },
});
