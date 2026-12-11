// Host memory samples (docs/plugins/host-metrics.md, phase 1): one `controller_host_samples` row per 10-minute slot,
// written by insert-or-ignore so a second controller or a repeated tick in the same slot writes nothing. Numbers and
// process names only, never a command line. Additive: a new table only, no backfill, safe to rerun.

import { defineMigration } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    await db.run(`CREATE TABLE IF NOT EXISTS controller_host_samples (
      slot_at              TEXT PRIMARY KEY,
      sampled_at           TEXT NOT NULL,
      swap_used_mb         INTEGER NOT NULL,
      swap_total_mb        INTEGER NOT NULL,
      free_memory_percent  INTEGER NOT NULL,
      processes            TEXT NOT NULL
    )`);
  },
});
