// The chat's item and decision helpers (design 04-chat-agent): the item cards of a reply, a Needs-you decision read from
// the item detail, and a session's preview. Split from chat.ts so work on the declarations does not touch them; chat-turn.ts
// imports from here, never the other way.

import { withoutContext } from "../../shared/chat-context.js";
import type { ItemDecisionFields } from "../../shared/item-decision.js";
import type { Declared } from "../registry.js";
import { array, jsonObject, nullable, object, optional, string } from "../schema.js";

export type Ctx = Parameters<Declared["run"]>[0];

/** The longest preview chat.turns gives, its ellipsis included. */
export const CHAT_PREVIEW_MAX = 120;

/**
 * A session's preview: its first question without the context line the Chat page puts before it (src/shared/chat-context.ts
 * withoutContext, the rule the dashboard uses), on one line, cut to CHAT_PREVIEW_MAX characters with an ellipsis; null
 * when the session has no question in words.
 */
export function previewOf(question: string | null): string | null {
  if (question === null) return null;
  const text = withoutContext(question).replace(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length <= CHAT_PREVIEW_MAX ? text : `${text.slice(0, CHAT_PREVIEW_MAX - 1).trimEnd()}…`;
}


/** The most rows of the bulk card, and the most cards beside it, of one reply: the rest stay in the reply's words. */
export const CARDS_MAX = 8;
/** An item a turn's read returned: its id as the read gave it, its title and whether the owner may merge it now. */
export interface ReadItem { id: string; title: string | null; merge: boolean; /** The read says the owner is next. */ needs: boolean }
/** The 8 characters an item is named by; overview.brief gives them, items.list the full id, so ids are compared by them. */
export const shortOf = (id: string): string => id.replace(/^wi_/, "").slice(0, 8);
export const CARD = object({
  id: string(), title: nullable(string()), why: jsonObject(), in_short: nullable(string()), evidence: nullable(string()), commands: array(jsonObject()),
});

/** The item cards of a reply: one per item, and one bulk card for two or more items that wait to merge, with one Merge action for all its rows. */
export const ITEM_CARDS = object({
  cards: array(CARD),
  bulk: optional(object({ command: string(), rows: array(object({ id: string(), title: nullable(string()), why: jsonObject() })) })),
});

/** A held write as its card shows it. */

/** The item detail fields chat.decision reads (src/ui/api.ts item). */
export interface ChatItemDetail {
  item: { id: string; title: string | null; why: { next_actor?: string } & Record<string, unknown>; stage?: string; merge?: { enabled: boolean; reason?: string | null } | null; has_changes?: boolean };
  thread: readonly { role: string; kind: string; body: string }[];
  commands: readonly Record<string, unknown>[];
  spec: { in_short: string | null } | null;
  proposals: readonly { id: string; commands: readonly { line: string }[] }[];
  /** What the owner is asked to do (shared/item-decision.ts), as the item page reads it. */
  decision: ItemDecisionFields;
}

/** One item's detail as the item API answers it, or its refusal. */
export async function itemDetail(c: Ctx, id: string) {
  const { answerOf, api } = await import("../../ui/api.js");
  return answerOf<ChatItemDetail>(await api(c.d, new URL(`http://chat/api/v1/items/${encodeURIComponent(id)}`)));
}

/** The ids of the read items a reply names, by short id or exact title (design 04-chat-agent, cards). */
export function namedIn(reply: string, read: readonly ReadItem[]): string[] {
  return read.filter((it) => reply.includes(shortOf(it.id)) || (it.title !== null && it.title !== "" && reply.includes(it.title))).map((it) => it.id);
}

/**
 * The item cards of a turn (design 04-chat-agent, 09-dashboard-chat-replies): the first 8 of the items the turn's show_cards
 * calls or its reply named (`shown`, by short or full id) that one of its reads returned and that need the owner; no call, no card. Two or more of them that the owner may merge are one bulk card; each other one that waits for the owner is a card.
 * Everything a card shows comes from the item's stored detail, never from the model's text. The 8 are counted before the groups.
 */
export async function itemCards(read: readonly ReadItem[], shown: readonly string[], detail: (id: string) => Promise<ChatItemDetail | { status: number }>) {
  const wanted = new Set(shown.map(shortOf));
  const named = read.filter((it) => it.needs && wanted.has(shortOf(it.id))).slice(0, CARDS_MAX);
  const details = async (rows: readonly ReadItem[]) =>
    (await Promise.all(rows.map((it) => detail(it.id)))).filter((d): d is ChatItemDetail => !("status" in d));
  const [toMerge, others] = await Promise.all([details(named.filter((it) => it.merge)), details(named.filter((it) => !it.merge))]);
  // The detail is newer than the read: an item merged or started meanwhile is in neither group.
  const merges = toMerge.filter((d) => d.item.merge?.enabled === true);
  const bulk = merges.length >= 2 ? merges : [];
  const cards = [...toMerge.filter((d) => !bulk.includes(d)), ...others].filter((d) => d.item.why.next_actor === "human");
  if (cards.length === 0 && bulk.length === 0) return undefined;
  return {
    cards: cards.map((d) => {
      const { title, why, in_short, evidence, commands } = decisionOf(d);
      return { id: d.item.id, title, why, in_short, evidence, commands };
    }),
    ...(bulk.length > 0 && { bulk: { command: "merge", rows: bulk.map((d) => ({ id: d.item.id, title: d.item.title, why: { ...d.item.why } })) } }),
  };
}

const TURNS_READ = 500;
/** A reopened chat's item cards: each answered turn's stored item ids, rebuilt as chat.send builds them, under that turn's last reply without tool calls. */
export async function withItems<M extends { role?: unknown; created_at?: unknown; tool_calls?: unknown }>(c: Ctx, session_id: string, messages: readonly M[]): Promise<M[]> {
  const turns = (await c.d.store.listChatTurns(TURNS_READ)).filter((t) => t.session_id === session_id && t.status === "answered" && t.item_ids?.length && t.finished_at !== null);
  const cards = new Map<M, unknown>();
  await Promise.all(turns.map(async (t) => {
    const reply = messages.findLast((m) => m.role === "assistant" && !(m.tool_calls as unknown[] | undefined)?.length && String(m.created_at) >= t.created_at && String(m.created_at) <= t.finished_at!);
    const items = reply && await itemCards(t.item_ids!.map((id) => ({ id, title: null, merge: true, needs: true })), t.item_ids!, (id) => itemDetail(c, id)).catch(() => undefined);
    if (items) cards.set(reply, items);
  }));
  return messages.map((m) => (cards.has(m) ? { ...m, items: cards.get(m) } : m));
}

/** A command refusal in the thread (marker `factory:refused:`): it answers a command, so it is no evidence for a wait. */
const isRefusal = (m: { kind: string; body: string }) => m.kind === "refused" || m.body.includes(" was not applied");

/**
 * The chat's decision from the item detail: the why as the question, In short and the newest factory message (not a
 * refusal) as evidence, the commands as the buttons, the pending proposals' typed lines, and the item's own decision
 * (its advice and main action). The item API gives Merge apart from its commands (`merge`), so an item the owner may
 * merge has it here as its first command. Ids stay data: the page shows none of them.
 */
export function decisionOf(d: ChatItemDetail) {
  const latest = [...d.thread].reverse().find((m) => m.role === "factory" && !isRefusal(m));
  return {
    waiting: d.item.why.next_actor === "human", title: d.item.title, why: { ...d.item.why }, in_short: d.spec?.in_short ?? null, evidence: latest?.body ?? null,
    commands: [...(d.item.merge?.enabled === true ? [{ name: "merge", allowed: true, reason: null }] : []), ...d.commands.map((x) => ({ ...x }))], proposals: d.proposals.map((p) => ({ id: p.id, lines: p.commands.map((x) => x.line) })),
    ...d.decision,
    stage: d.item.stage ?? null, merge: d.item.merge ? { enabled: d.item.merge.enabled, reason: d.item.merge.reason ?? null } : null, has_changes: d.item.has_changes === true,
  };
}
