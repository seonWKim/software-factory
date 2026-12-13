// The owner's chats (design 04-chat-agent): chats.recent lists the conversations the Chat page offers to open again.
// One row per session, unlike chat.turns, which lists turns. Read only.

import { type Declared, declare } from "../registry.js";
import { array, integer, nullable, number, object, optional, string } from "../schema.js";
import { previewOf } from "./chat.js";

/** chats.recent's rows when no limit is given, and the most it gives. */
export const CHATS_LIMIT = 20;
export const CHATS_MAX = 100;

export const CHATS: readonly Declared[] = [
  declare({
    id: "chats.recent", area: "chats",
    description: `The owner's chats, newest first by the owner's last message, at most limit (default ${CHATS_LIMIT}, at most ${CHATS_MAX}): each with its session_id (chat.transcript reads it, chat.send continues it), `
      + "its preview (the first question, without its context line, on one line and cut as chat.turns cuts it) and last_at. total counts every chat, not only the rows given. "
      + "A chat whose first message has no words, the Factory thread and an automated check's chat (a session_id that starts with check_) are not listed; a notice added to a chat does not move it.",
    permission: "owner", method: "GET", path: "/api/v1/chats/recent",
    input: object({ limit: optional(number()) }),
    output: object({ chats: array(object({ session_id: string(), preview: nullable(string()), last_at: string() })), total: integer() }),
    run: async (c, i) => {
      const { Withholder } = await import("../../ui/withhold.js");
      const w = new Withholder(c.d.scanner);
      const limit = Math.min(CHATS_MAX, Math.max(1, Math.floor(i.limit ?? CHATS_LIMIT)));
      const [chats, total] = await Promise.all([c.d.store.listChatSessions(limit), c.d.store.countChatSessions()]);
      return {
        // Scanned whole, then cut: a cut first could leave the part of a secret no scan knows.
        chats: await Promise.all(chats.map(async (s) => ({ session_id: s.session_id, preview: previewOf((await w.plain(s.question)).text), last_at: s.last_at }))),
        total,
      };
    },
  }),
];
