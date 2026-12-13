// The lines a chat turn adds to the model's reply for what it left out (design 04-chat-agent): what the turn added, a
// refused write, the context files it read; and the readers of the turn's tool results that find them.

import type { NewChatMessage } from "../interfaces/factory-store.js";
import type { LLMToolCall } from "../shared/llm-provider.js";
import { CHAT_BUILD } from "./authorize.js";

/** What a turn added: a task, a build (`built`), or a revision (`revised`: held, or sent). */
export type Added = { id: string; title: string; built?: true; revised?: "held" | "sent" };
/** The reply, with a line naming the task add_task stored, or the item build_change started (`built`), when the reply does not name its ID. */
export function namingAdded(reply: string, added: Added | null): string {
  if (added === null || reply.includes(added.id)) return reply;
  const line = added.revised ? (added.revised === "held" ? `Revision of ${added.id} is waiting for your click.` : `Sent a revision of ${added.id}.`) : added.built ? `Started build ${added.id}: ${added.title}.` : `Added task ${added.id}: ${added.title}.`;
  return reply.trim() === "" ? line : `${reply.trimEnd()}\n\n${line}`;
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
