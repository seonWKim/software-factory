// The merge queue's failure memory (design 10-event-driven, 2026-12-12, wi_d779407a): the branch head an entry had
// when a batch holding it came back red (`suspect_head`), so after the base moves it is checked alone before it joins
// a batch again. Additive: one nullable column, no backfill (an entry already in the queue is no suspect), safe to rerun.

import { defineMigration, tableColumns } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    if (!(await tableColumns(db, "controller_merge_queue_entries")).includes("suspect_head")) {
      await db.run("ALTER TABLE controller_merge_queue_entries ADD COLUMN suspect_head TEXT");
    }
  },
});
