// Removed chats (design 04-chat-agent, 2026-12-13): `controller_chat_removals`, one row per chat the owner removed. It
// holds the session id and the time only, and stays after the chat's messages are gone, so a message sent late to a
// removed chat is refused instead of starting a chat under the old id. Additive: a new table only, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_chat_removals";

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    session_id  TEXT NOT NULL PRIMARY KEY,
    removed_at  TEXT NOT NULL
  )`);
  },
});
