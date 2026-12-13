// Imported skills checked as a whole folder (design 11-plugin-import): `folder_sha256` on `ext_skill_refs` is the
// skill folder's version (skillVersion) at import; null for a command, and for a row stored before this column, which is
// compared by its SKILL.md only. Additive: one nullable column, no backfill, safe to rerun.

import { tableColumns } from "../migrate/copy-tables.js";
import { defineMigration } from "../migrate/migration.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    if ((await tableColumns(db, "ext_skill_refs")).includes("folder_sha256")) return;
    await db.run(`ALTER TABLE ext_skill_refs ADD COLUMN folder_sha256 TEXT`);
  },
});
