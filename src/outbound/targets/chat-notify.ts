// The owner's Needs-you notices in the Factory chat (design 09-notifications): the `chat` notify target. Outbound hands
// it the notices of one 60 s batch, already egress-scanned (G5); they go out as one assistant message, one line each,
// appended to the newest chat in the owner's list (the one Continue your last chat opens, never a check's hidden chat) after whatever it holds by then, so
// a turn running there keeps its place. With no chat yet it throws, so outbound retries until the first one. The chat is local: no external call, always on, never in `notify_channels`.

import type { ActionRow } from "../intents.js";
import type { DeliveryTarget } from "./target.js";

/** The source type of a chat notice's intent target. */
export const CHAT_NOTIFY_TYPE = "chat";

/** What the target needs of the chat's store. */
export interface ChatPoster {
  getWorkItem(id: string): Promise<{ blocked_on: string } | null>;
  listChatSessions(limit: number): Promise<readonly { session_id: string }[]>;
  appendChatMessages(session_id: string, messages: readonly { seq: number; role: "assistant"; content: string }[], next: object): Promise<boolean>;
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
    // A notice waits up to 60 s in the queue: leave out an item decided meanwhile (a row with no item stays).
    const kept: ActionRow[] = [];
    for (const row of rows) {
      const item = row.work_item_id ? await chat.getWorkItem(row.work_item_id) : null;
      if (!row.work_item_id || item?.blocked_on === "human") kept.push(row);
    }
    if (kept.length === 0) return;
    const session = (await chat.listChatSessions(1))[0]?.session_id;
    if (session === undefined) throw new Error("no chat session yet; the notice waits for the first chat");
    const line = { seq: 0, role: "assistant" as const, content: kept.map(chatLine).join("\n") };
    if (!(await chat.appendChatMessages(session, [line], {}))) throw new Error("the chat was removed meanwhile; the notice goes to the next one");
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
