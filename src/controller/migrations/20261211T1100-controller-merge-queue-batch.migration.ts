// The merge queue's batch check (design 10-event-driven, 2026-12-11, wi_90fde541): entries checked together by one
// merge-check run share a `batch_id`, so a second replica or a restart continues the same batch or bisect. Additive:
// one nullable column, no backfill (an entry already in the queue has none and is checked alone), safe to rerun.

import { defineMigration, tableColumns } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    if (!(await tableColumns(db, "controller_merge_queue_entries")).includes("batch_id")) {
      await db.run("ALTER TABLE controller_merge_queue_entries ADD COLUMN batch_id TEXT");
    }
  },
});
