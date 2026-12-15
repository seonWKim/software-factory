// Stored dashboard replies keep the refusal code (design 04-app-requests, 2026-12-14): one nullable TEXT column on
// `inbound_commands`. Additive, with no backfill: existing rows keep NULL. The column check makes a rerun change nothing.

import { defineMigration, tableColumns } from "../../state/index.js";

const TABLE = "inbound_commands";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if (!(await tableColumns(db, TABLE)).includes("refusal_code")) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN refusal_code TEXT`);
  },
});
