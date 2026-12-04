// Pending automation runs (phase 1 of 2 of local-task-tk_a3f9780f): one `controller_automation_pending_runs` row per
// confirmed run, the queue a paired source polls (src/ui/activity-ingest.ts) and phase 2's capability writes. A run is
// one confirmed held write (`held_id`, unique, so a confirm sent twice queues once) with its steps (JSON); its `status`
// is pending, then claimed (one conditional update, with `claimed_at` and the claiming source in `claimed_by`), then
// done or failed once, with the `reason` and `finished_at`. The table keeps the owner prefix the table-ownership rule
// asks for. Additive: a new table and its index, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_automation_pending_runs";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    id           TEXT PRIMARY KEY,
    held_id      TEXT NOT NULL UNIQUE,
    steps        TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
    reason       TEXT,
    created_at   TEXT NOT NULL,
    claimed_at   TEXT,
    claimed_by   TEXT,
    finished_at  TEXT
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE INDEX IF NOT EXISTS controller_automation_pending_runs_status ON ${TABLE} (status, created_at)`);
  },
});
