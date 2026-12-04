// The one computer run slot (design 05-computer-use, phase 1 of 2 of local-task-tk_8d565a24): one
// `controller_computer_runs` row, slot `desktop`, held by the computer run in progress (`run_id`), with when it was
// claimed and when its lease expires (ISO, the store's Clock). A claim is a conditional update on `expires_at`, so only
// one computer run is active at a time. Additive: a new table, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_computer_runs";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    slot        TEXT PRIMARY KEY,
    run_id      TEXT NOT NULL,
    claimed_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
  },
});
