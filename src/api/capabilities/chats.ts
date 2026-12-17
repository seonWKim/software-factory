// The owner's chats (design 04-chat-list): chats.recent lists the conversations the Chat page offers to open again,
// one row per session, unlike chat.turns, which lists turns; chats.remove removes one for good.

import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, nullable, number, object, optional, string } from "../schema.js";
import { previewOf } from "./chat-items.js";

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
  declare({
    id: "chats.remove", area: "chats",
    description: "Remove one chat (session_id from chats.recent) for good: its messages, images and the stored messages of its stopped turns are deleted, and what it still held for the owner's Confirm is cancelled. "
      + "What the chat cost, when its turns ran and how they ended stay, with no word of it, and so do the tasks and changes it made. "
      + "A message sent to it later is refused (chat.send, 409). Removing it again changes nothing (removed false). "
      + "409 while a turn of it is running and for the Factory thread; 404 when nothing is stored under the id; 403 for anyone but the owner. From a chat turn it is held for the owner's Confirm in every permission mode.",
    permission: "owner", method: "POST", path: "/api/v1/chats/remove",
    input: object({ session_id: string() }), output: object({ removed: boolean() }),
    run: async (c, i) => {
      const pauses = c.d.pauses; // write-routes.ts serves the registry's writes only with pauses wired
      if (pauses === undefined) return refuse(404, "Not found.");
      const [{ ownerOf }, { FACTORY_THREAD }] = await Promise.all([import("../../ui/rules-api.js"), import("../../shared/stores/chat.js")]);
      const who = await ownerOf(c.d, pauses, "removes a chat");
      if ("error" in who) return refuse(403, who.error);
      if (i.session_id === FACTORY_THREAD) return refuse(409, "The Factory thread cannot be removed: the coordinator works in it.");
      const did = await c.d.store.removeChatSession(i.session_id);
      if (did === "running") return refuse(409, "This chat is still answering. Wait for the answer or stop it, then remove the chat.");
      if (did === "unknown") return refuse(404, "No chat has this id.");
      return { removed: did === "removed" };
    },
  }),
];
