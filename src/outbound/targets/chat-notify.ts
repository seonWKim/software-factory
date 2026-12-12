// The owner's Needs-you notices in the Factory chat (design 09-notifications): the `chat` notify target. Outbound hands
// it the notices of one 60 s batch, already egress-scanned (G5); they go out as one assistant message, one line each,
// appended to the owner's newest chat session (the one Continue your last chat opens). With no chat yet it throws, so
// outbound retries until the first one. The chat is local: no external call, always on, never in `notify_channels`.

import type { ActionRow } from "../intents.js";
import type { DeliveryTarget } from "./target.js";

/** The source type of a chat notice's intent target. */
export const CHAT_NOTIFY_TYPE = "chat";

/** What the target needs of the chat's store. */
export interface ChatPoster {
  listChatTurns(limit: number): Promise<readonly { session_id: string }[]>;
  listChatMessages(session_id: string): Promise<readonly { seq: number }[]>;
  appendChatMessages(session_id: string, messages: readonly { seq: number; role: "assistant"; content: string }[]): Promise<boolean>;
}

const TITLE_MAX = 120;

/** One notice's line: the kind, the title cut to one line, the reason, and a link to the item's chat card. */
export function chatLine(row: ActionRow): string {
  const a = row.args;
  const title = String(a.title ?? "").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || "Untitled item";
  const reason = String(a.reason ?? "").replace(/\s+/g, " ").trim();
  const id = String(a.work_item_id ?? row.work_item_id ?? "");
  return `🙋 Needs you: ${title}${reason ? `: ${reason}` : ""} ([open](/app/chat?item=${encodeURIComponent(id)}))`;
}

export function chatNotifyTarget(chat: ChatPoster | null | undefined): DeliveryTarget {
  const post = async (rows: readonly ActionRow[]) => {
    if (!chat || rows.length === 0) return;
    const session = (await chat.listChatTurns(1))[0]?.session_id;
    if (session === undefined) throw new Error("no chat session yet; the notice waits for the first chat");
    const seq = (await chat.listChatMessages(session)).reduce((m, r) => Math.max(m, r.seq), 0) + 1;
    if (!(await chat.appendChatMessages(session, [{ seq, role: "assistant", content: rows.map(chatLine).join("\n") }]))) {
      throw new Error("the chat session moved on; the notice is posted again");
    }
  };
  return {
    name: "chat-notify",
    accepts: (d) => d.kind === "action" && d.row.action === "notify" && d.row.source_type === CHAT_NOTIFY_TYPE && chat != null,
    async deliver(d) {
      if (d.kind !== "action") throw new Error("chat-notify delivers notices only");
      await post([d.row]);
      return { url: null };
    },
    deliverBatch: post,
  };
}
