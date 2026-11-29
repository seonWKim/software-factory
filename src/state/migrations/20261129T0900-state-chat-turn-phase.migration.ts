// A chat turn's phase (design 04-chat-agent, 2026-11-29): `controller_chat_turns.phase`, what a running turn is doing,
// one of writing, reading or adding_task (a fixed list, never model text), cleared when the turn ends. Additive: one
// nullable TEXT column with a check, no backfill (a row stored before reads NULL). The column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_chat_turns";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if ((await tableColumns(db, TABLE)).includes("phase")) return;
    await db.run(`ALTER TABLE ${TABLE} ADD COLUMN phase TEXT CHECK (phase IN ('writing', 'reading', 'adding_task'))`);
  },
});
