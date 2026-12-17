// Page reads (phase 1 of 2 of local-1e90eeb9): one `controller_browser_page_reads` row per read request, the queue a
// paired source claims, answers or fails (design 05-browser). `request_id` is the key, so a request queues once;
// `status` is pending, then claimed (`claimed_at`, `claimed_by`), then answered (`answer`, JSON) or failed (`reason`).
// Additive: a new table and its index, no backfill, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_browser_page_reads";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    request_id   TEXT PRIMARY KEY,
    url          TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'answered', 'failed')),
    queued_at    TEXT NOT NULL,
    claimed_at   TEXT,
    claimed_by   TEXT,
    finished_at  TEXT,
    answer       TEXT,
    reason       TEXT
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE INDEX IF NOT EXISTS controller_browser_page_reads_status ON ${TABLE} (status, queued_at)`);
  },
});
