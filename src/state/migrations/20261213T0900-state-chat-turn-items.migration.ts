// The item cards of an answered chat turn (design 04-chat-agent, 2026-12-12): `controller_chat_turns.item_ids`, their
// ids as a JSON array, so a reopened turn can show them again. Additive: one nullable TEXT column, no backfill (a row
// stored before reads NULL). The column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_chat_turns";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if ((await tableColumns(db, TABLE)).includes("item_ids")) return;
    await db.run(`ALTER TABLE ${TABLE} ADD COLUMN item_ids TEXT`);
  },
});
