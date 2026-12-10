// Test slot times (design 04-pre-push-gates, test slots, 2026-12-07): `slot_granted_at` (the first grant of the attempt)
// and `slot_released_at` (its last release) on `worker_run_attempts`. Additive: two nullable columns, no backfill (an
// attempt with no slot, and every attempt stored before, leaves them null), safe to rerun.

import { defineMigration, tableColumns } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    const have = await tableColumns(db, "worker_run_attempts");
    for (const c of ["slot_granted_at", "slot_released_at"]) if (!have.includes(c)) await db.run(`ALTER TABLE worker_run_attempts ADD COLUMN ${c} TEXT`);
  },
});
