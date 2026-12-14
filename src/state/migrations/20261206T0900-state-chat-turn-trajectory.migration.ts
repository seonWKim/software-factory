// A stopped chat turn's trajectory (design 04-chat-agent, 2026-12-06): `controller_chat_turns.trajectory`, the scanned
// messages (with their seqs, no images) of a turn that stopped on too_many_steps or model_cut_off, as JSON, so
// chat.continue can resume it. Additive: one nullable TEXT column, no backfill (a row stored before reads NULL). The
// column check makes a rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "controller_chat_turns";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    if ((await tableColumns(db, TABLE)).includes("trajectory")) return;
    await db.run(`ALTER TABLE ${TABLE} ADD COLUMN trajectory TEXT`);
  },
});
