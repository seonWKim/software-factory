// The end of each computer goal run (design 05-computer-use, goal runs): one `controller_computer_goal_screenshots`
// row per goal run (`run_id`, `cg_<held write id>`), written once when the run ends, with its status (done or stopped),
// the reason it stopped, the last screenshot the model saw after the egress scan (PNG base64 with its size; empty when
// it saw none) and when it ended (ISO, the store's Clock). The run's result goes to `controller_activity` in the same
// write, so a second finish of one run adds neither row. Additive: a new table, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_computer_goal_screenshots";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    run_id       TEXT PRIMARY KEY,
    status       TEXT NOT NULL,
    reason       TEXT,
    image        TEXT,
    width        INTEGER,
    height       INTEGER,
    finished_at  TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
  },
});
