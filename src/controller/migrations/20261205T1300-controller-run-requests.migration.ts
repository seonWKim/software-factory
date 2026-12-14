// The run scheduler's requests (design 05-dependencies, run scheduler): one `controller_run_requests` row per run id and
// attempt, recorded when the scheduler publishes RunRequested on runs.requests, so a repeated tick or a second
// controller requests nothing twice, and a requeued attempt (a new attempt number) is requested again. `withdrawn_at`
// marks a request whose run may no longer start, so it stops counting toward the cap. Ids and times only. Additive: a
// new table only, no backfill, safe to rerun.

import { defineMigration } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    await db.run(`CREATE TABLE IF NOT EXISTS controller_run_requests (
      run_id        TEXT NOT NULL,
      attempt       INTEGER NOT NULL,
      requested_at  TEXT NOT NULL,
      withdrawn_at  TEXT,
      PRIMARY KEY (run_id, attempt)
    )`);
  },
});
