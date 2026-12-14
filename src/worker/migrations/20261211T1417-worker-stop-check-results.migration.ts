// Stop check results (design 04-pre-push-gates): one `worker_stop_check_results` row per work item, head commit and
// check list hash (`checks`), holding whether the gate Stop check passed, else the check that failed and the block
// reason the agent got. A resume or fix step on an unchanged head reads it instead of running the list again; the key
// makes the write a conditional insert. Additive: a new table only, no backfill, safe to rerun.

import { defineMigration } from "../../state/index.js";

const TABLE = "worker_stop_check_results";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    work_item_id  TEXT NOT NULL,
    head_sha      TEXT NOT NULL,
    checks        TEXT NOT NULL,
    passed        INTEGER NOT NULL,
    failed_check  TEXT,
    reason        TEXT,
    run_id        TEXT NOT NULL,
    recorded_at   TEXT NOT NULL,
    PRIMARY KEY (work_item_id, head_sha, checks)
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
  },
});
