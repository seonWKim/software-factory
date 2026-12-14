// The lines a chat turn adds to the model's reply for what it left out (design 04-chat-agent): what the turn added, the
// open work add_task found (design 04-chat-status), a refused write, the context files it read; the readers of the
// turn's tool results that find them; and the check for item and task ids the model invented.

import type { FactoryStore, NewChatMessage } from "../interfaces/factory-store.js";
import type { LLMToolCall } from "../shared/llm-provider.js";
import { CHAT_BUILD } from "./authorize.js";
import type { OpenWork } from "./chat-agent-tools.js";

/** What a turn added: a task, a build (`built`), or a revision (`revised`: held, or sent). */
export type Added = { id: string; title: string; built?: true; revised?: "held" | "sent" };
/** The reply, with a line naming the task add_task stored, or the item build_change started (`built`), when the reply does not name its ID. */
export function namingAdded(reply: string, added: Added | null): string {
  if (added === null || reply.includes(added.id)) return reply;
  const line = added.revised ? (added.revised === "held" ? `Revision of ${added.id} is waiting for your click.` : `Sent a revision of ${added.id}.`) : added.built ? `Started build ${added.id}: ${added.title}.` : `Added task ${added.id}: ${added.title}.`;
  return reply.trim() === "" ? line : `${reply.trimEnd()}\n\n${line}`;
}

/** The reply, with an "Already open" line for each open_work candidate add_task named that the reply does not name, at most 3. */
export function namingOpen(reply: string, open: readonly OpenWork[]): string {
  const lines = open.filter((o) => !reply.includes(o.id)).slice(0, 3).map((o) => `Already open: ${o.id}: ${o.title} (${o.stage}).`);
  if (lines.length === 0) return reply;
  return reply.trim() === "" ? lines.join("\n") : `${reply.trimEnd()}\n\n${lines.join("\n")}`;
}

/** The reply, with each call_write refusal it does not show as a line of its own. */
export function namingRefused(reply: string, refused: readonly string[]): string {
  const missing = refused.filter((r) => !reply.includes(r));
  if (missing.length === 0) return reply;
  const lines = missing.join("\n");
  return reply.trim() === "" ? lines : `${reply.trimEnd()}\n\n${lines}`;
}

/** The reply, with a line naming each context file context_read answered that the reply does not name (design 08-contexts). */
export function namingSources(reply: string, read: ReadonlyMap<string, string>): string {
  const missing = [...read].filter(([, path]) => !reply.includes(path)).map(([named]) => named);
  if (missing.length === 0) return reply;
  const line = `Source: ${missing.join(", ")}.`;
  return reply.trim() === "" ? line : `${reply.trimEnd()}\n\n${line}`;
}

/** The context and path of a context_read result, or null for any other call or an error. */
export function contextFile(call: LLMToolCall, content: string): { context: string; path: string } | null {
  if (call.name !== "context_read") return null;
  try {
    const v = JSON.parse(content) as { context?: unknown; path?: unknown } | null;
    return typeof v?.context === "string" && typeof v.path === "string" ? { context: v.context, path: v.path } : null;
  } catch {
    return null;
  }
}

/** Each stored tool result of a turn with the call it answers, in order. */
export function resultsOf(turn: readonly Pick<NewChatMessage, "role" | "content" | "tool_calls" | "tool_call_id">[]): { call: LLMToolCall; content: string }[] {
  const calls = new Map(turn.flatMap((m) => m.tool_calls ?? []).map((c) => [c.id, c]));
  return turn.flatMap((m) => {
    const call = m.role === "tool" && m.tool_call_id !== undefined ? calls.get(m.tool_call_id) : undefined;
    return call ? [{ call, content: m.content }] : [];
  });
}

/** What an add_task or build_change result shows. */
export function addedOf(call: LLMToolCall, content: string): Added | null {
  if (call.name !== "add_task" && call.name !== CHAT_BUILD.tool) return null;
  try { const v = JSON.parse(content) as { outcome?: unknown; task?: { id?: unknown; title?: unknown }; work_item_id?: unknown; title?: unknown } | null;
    if (v?.outcome === "added" && typeof v.task?.id === "string" && typeof v.task.title === "string") return { id: v.task.id, title: v.task.title };
    if (v?.outcome === "built" && typeof v.work_item_id === "string" && typeof v.title === "string") return { id: v.work_item_id, title: v.title, built: true };
  } catch { /* not JSON: shows no task */ }
  return null;
}

/** The task an add_task result in the turn shows added, or the item a build_change result shows built, or null (a resumed turn's reply still names it). */
export function addedIn(turn: readonly NewChatMessage[]): Added | null {
  for (const { call, content } of resultsOf(turn)) {
    const added = addedOf(call, content);
    if (added) return added;
  }
  return null;
}

/**
 * An item or task id a text names: wi_… or tk_…, full or short, or a bare short id, 8 hex characters with a letter and
 * a digit that stand alone (no date, no word, no part of a longer hash, a link or a path).
 */
const NAMED_ID = /\b(?:wi|tk)_[A-Za-z0-9_-]*[A-Za-z0-9]|(?<![\w/.#?&=%-])(?=\d*[a-f])(?=[a-f]*\d)[0-9a-f]{8}(?![\w/-]|\.\w)/g;
/** The end of a text still being written that is, or may become, such an id. */
const OPEN_ID = /\b(?:wi?|tk?|(?:wi|tk)_[A-Za-z0-9_-]*)$|(?<![\w/.#?&=%-])[0-9a-f]{1,8}$/;
/** The reply of a turn whose second try still names an invented id. */
export const CHAT_INVENTED_ID_NOTE = "I could not check the item and alert ids in that answer against live data, so I left it out. Ask again to retry.";
/** What the model reads after its rejected reply; never stored. */
export const inventedIdFeedback = (ids: readonly string[]): string => `Your reply names ${ids.join(", ")}, which no tool result in this turn contained. Call call_feature for them first, then answer.`;

/** Whether `known`, the text the model was given, shows `id`: whole, or for a short id (8 or more hex characters) as the start of a full one or without its prefix; a bare one, as the start of any hex run. */
function shows(known: string, id: string): boolean {
  if (!/^(?:wi|tk)_/.test(id)) return new RegExp(`(?<![0-9a-f])${id}`).test(known);
  const ids: readonly string[] = known.match(NAMED_ID) ?? [], rest = id.slice(3);
  return ids.includes(id) || (/^[0-9a-f-]{8,}$/.test(rest) && (ids.some((k) => k.startsWith(id)) || new RegExp(`\\b${rest}`).test(known)));
}

/** The ids `reply` names that `known` does not show and that are no stored item's or task's, full or short. The store is read only for an id `known` lacks. */
export async function inventedIds(reply: string, known: string, store: Partial<Pick<FactoryStore, "findWorkItemIds" | "findTaskIds">>): Promise<string[]> {
  const invented: string[] = [];
  for (const id of new Set(reply.match(NAMED_ID) ?? [])) {
    if (shows(known, id)) continue;
    const rest = id.replace(/^(?:wi|tk)_/, ""), long = rest.length >= 8;
    const item = long && !id.startsWith("tk_") ? await store.findWorkItemIds?.(`wi_${rest}`) : [];
    const task = long && !id.startsWith("wi_") && !item?.length ? await store.findTaskIds?.(`tk_${rest}`) : [];
    if (!item?.length && !task?.length) invented.push(id);
  }
  return invented;
}

/** Passes a reply's pieces to `onText` as they are written, up to the first id `known` does not show; the rest waits for `flush`, so an invented id never streams. */
export function idGate(known: string, onText: (piece: string) => void): { write: (piece: string) => void; flush: () => void; wrote: () => boolean } {
  let text = "", sent = 0;
  const upTo = (end: number): void => {
    if (end <= sent) return;
    onText(text.slice(sent, end));
    sent = end;
  };
  return {
    write: (piece) => {
      text += piece;
      const unknown = [...text.matchAll(NAMED_ID)].find((m) => m.index >= sent && !shows(known, m[0]))?.index;
      upTo(Math.min(unknown ?? text.length, OPEN_ID.exec(text)?.index ?? text.length));
    },
    flush: () => upTo(text.length),
    wrote: () => sent > 0,
  };
}
