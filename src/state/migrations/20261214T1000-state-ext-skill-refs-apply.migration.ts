// Where an imported skill applies (design 11-plugin-import): `run_kinds` and `file_patterns` on `ext_skill_refs` are JSON
// arrays the owner chose with plugins.skills.apply; null until then, and for a command. Additive: two nullable columns,
// no backfill, each guarded by tableColumns so it is safe to rerun.

import { tableColumns } from "../migrate/copy-tables.js";
import { defineMigration } from "../migrate/migration.js";

export default defineMigration({
  change: "additive",
  tables: [],
  async up(db) {
    const have = await tableColumns(db, "ext_skill_refs");
    if (!have.includes("run_kinds")) await db.run(`ALTER TABLE ext_skill_refs ADD COLUMN run_kinds TEXT`);
    if (!have.includes("file_patterns")) await db.run(`ALTER TABLE ext_skill_refs ADD COLUMN file_patterns TEXT`);
  },
});
