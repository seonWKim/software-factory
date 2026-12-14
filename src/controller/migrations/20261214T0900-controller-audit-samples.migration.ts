// Audit samples (design 06-measurement, phase 1): one `controller_audit_samples` row per merge the owner is asked to
// audit, written by insert-or-ignore on merge_sha so a repeat inserts nothing. Additive: a new table only, no backfill.

import { defineMigration } from "../../state/index.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    await db.run(`CREATE TABLE IF NOT EXISTS controller_audit_samples (
      merge_sha     TEXT PRIMARY KEY,
      work_item_id  TEXT NOT NULL,
      sampled_at    TEXT NOT NULL
    )`);
  },
});
