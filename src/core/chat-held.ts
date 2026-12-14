// A stored chat as the page opens it, and the held cards under its replies (design 04-chat-agent, 09-dashboard-chat): a chat opened again shows the card its reply
// had. No message names its held write (the model would read the id), so each write is put under the reply of the turn
// its key names, by time, and its words come from the arguments it was held with.

import type { ChatMessageRecord, FactoryStore } from "../interfaces/factory-store.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import { chatTurnOf } from "../shared/stores/chat.js";
import type { HeldWrite } from "../shared/stores/held-writes.js";
import { CHAT_ADD_TASK, CHAT_BUILD, CHAT_COMPUTER_GOAL, CHAT_WRITES } from "./authorize.js";
import type { HeldInTurn } from "./chat-tool-call.js";
import { parseQuickAdd } from "./quick-add.js";
import { redactDeep, redactMessage } from "./secret-guard.js";

/** The most held writes read for one chat, newest first: an older card is left out. */
const HELD_READ = 500;

type HeldReads = Pick<FactoryStore, "listHeldWrites" | "getChatTurn" | "commandRefusal">;

/** A held write under the stored reply `seq`; `state` is how the owner answered it, absent while it waits. */
export interface HeldInReply extends HeldInTurn { seq: number; state?: "confirmed" | "cancelled" }

/** What a held write's card says, as its tool said it when it was held. A plugin import's count and names were read from the configs then and are not stored, so it has none. */
function cardWords({ command, args: [first = "", body = ""] }: HeldWrite): Pick<HeldInTurn, "summary" | "body"> {
  if (command === CHAT_COMPUTER_GOAL.command) return { summary: first };
  if (command !== CHAT_BUILD.command && command !== CHAT_ADD_TASK.command) return {};
  const task = command === CHAT_ADD_TASK.command ? parseQuickAdd(first) : null;
  const summary = task === null ? first : task.ok ? task.task.title.trim() : "";
  return { ...(summary !== "" && { summary }), ...(body !== "" && { body }) };
}

const isHeld = (content: string): boolean => {
  try {
    return (JSON.parse(content) as { outcome?: unknown } | null)?.outcome === "held";
  } catch {
    return false;
  }
};

/** The replies whose turn held a write, in order. */
function repliesThatHeld(messages: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  let held = false;
  return messages.filter((m) => {
    if (m.role === "user") held = false;
    else if (m.role === "tool") held ||= isHeld(m.content);
    const reply = held && m.role === "assistant" && !m.tool_calls?.length;
    if (reply) held = false;
    return reply;
  });
}

/** The cards of a session's stored `messages`, oldest first; none when no reply held a write, with no read of the store. */
export async function heldInReplies(store: HeldReads, messages: readonly ChatMessageRecord[]): Promise<HeldInReply[]> {
  const replies = repliesThatHeld(messages);
  if (replies.length === 0) return [];
  const { session_id } = replies[0]!;
  const rows = await Promise.all((await store.listHeldWrites(HELD_READ)).reverse().map(async (w): Promise<HeldInReply[]> => {
    const turn_id = chatTurnOf(w.key);
    const tool = CHAT_WRITES.find((c) => c.command === w.command)?.tool;
    if (turn_id === undefined || tool === undefined || w.created_at > replies.at(-1)!.created_at) return [];
    const turn = await store.getChatTurn(turn_id);
    if (turn?.session_id !== session_id || turn.finished_at === null) return [];
    // The turn's own reply: stored after the write and before the turn ended. An Edit removed the reply it replaced.
    const reply = replies.find((m) => m.created_at >= w.created_at && m.created_at <= turn.finished_at!);
    if (reply === undefined) return [];
    // A write the factory refused was confirmed first: chat.held-result gives the page the reason.
    const state = w.status === "pending" ? undefined : w.status === "refused" && (await store.commandRefusal(`chat-held:${w.id}`)) === null ? "cancelled" as const : "confirmed" as const;
    return [{ seq: reply.seq, id: w.id, tool, ...cardWords(w), ...(state && { state }) }];
  }));
  return rows.flat();
}

/** chat.transcript's answer: the session's messages without what looks like a secret, each image by its name and type only, and the cards its replies held. */
export async function transcriptOf(store: HeldReads & Pick<FactoryStore, "listChatMessages">, scanner: Pick<EgressScanner, "scan" | "redact">, session_id: string) {
  const stored = await store.listChatMessages(session_id);
  const held = await heldInReplies(store, stored);
  return {
    messages: (await Promise.all(stored.map((m) => redactMessage(scanner, m)))).map(({ images, ...m }) => ({
      ...m, ...(images?.length && { images: images.map(({ id, name, media_type, size_bytes }) => ({ id, name, media_type, size_bytes })) }),
    })),
    ...(held.length > 0 && { held: (await redactDeep(scanner, held)) as HeldInReply[] }),
  };
}
