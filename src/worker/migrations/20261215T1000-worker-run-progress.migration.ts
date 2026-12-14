// A run's last progress (design 05-restarts): `last_progress_at` and `last_tool` on `worker_runs`, written by the
// worker that holds the run's lease on model output, a tool call start (with its name) and a change in the run folder.
// Additive: two nullable columns, no backfill (an existing run has none), safe to rerun.

import { defineMigration, tableColumns } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    const columns = await tableColumns(db, "worker_runs");
    if (!columns.includes("last_progress_at")) await db.run("ALTER TABLE worker_runs ADD COLUMN last_progress_at TEXT");
    if (!columns.includes("last_tool")) await db.run("ALTER TABLE worker_runs ADD COLUMN last_tool TEXT");
  },
});
