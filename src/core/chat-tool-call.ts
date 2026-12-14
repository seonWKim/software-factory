// One tool call of a chat turn (design 04-chat-agent): the phase it runs in, its run (a write here, a read through the
// broker) and what the model reads of a write held for the owner.

import type { ChatTurnPhase } from "../interfaces/factory-store.js";
import type { LLMToolCall } from "../shared/llm-provider.js";
import type { ToolBroker, ToolCallContext } from "../shared/tool-broker.js";
import { CHAT_BUILD } from "./authorize.js";
import type { ChatWriteTool } from "./chat-agent-tools.js";
import { REVISE_BUILD } from "./chat-build.js";

/** A write the turn held for the owner's Confirm (design 04-chat-agent): its held write's id, the chat tool that held it and a summary of what it holds, in the owner's words when the tool gave one, with the body under it (what a build changes, a task's text). Page data: the model sees none of the three. */
export interface HeldInTurn { id: string; tool: string; summary?: string; body?: string }

/**
 * The phase a tool call runs in: adding_task for add_task, reading for an offered read-only tool, plugins_import
 * (it scans the configs first) or suggestion_answer, null for a name the turn does not offer (refused without running, so the phase stays
 * as it was). Never the tool's name.
 */
export const toolPhase = (call: LLMToolCall, allowed: ReadonlySet<string>, writes: readonly ChatWriteTool[]): ChatTurnPhase | null => {
  const write = writes.find((w) => w.descriptor.name === call.name);
  if (write) return write.descriptor.name === "add_task" || write.descriptor.name === CHAT_BUILD.tool || write.descriptor.name === REVISE_BUILD ? "adding_task" : "reading";
  return allowed.has(call.name) ? "reading" : null;
};

/** What the model reads for a held write in place of its id and the gate's `confirm <id>` reply: the page shows the card, whose buttons differ by tool. */
export const HELD_FOR_CONFIRM = "Held: the page asks the owner under the reply, with its own buttons. Nothing is written, drafted or started yet.";

/**
 * A write's held content as the model reads it: no held write id and no `confirm <id>` line (they are page data, which
 * `held` collects with the tool's name), the message HELD_FOR_CONFIRM. Any other content as it is.
 */
function heldForModel(content: unknown, tool: string, held: HeldInTurn[]): unknown {
  if (typeof content !== "object" || content === null || (content as { outcome?: unknown }).outcome !== "held") return content;
  const { held_write, summary, body, message: _message, ...rest } = content as { held_write?: unknown; summary?: unknown; body?: unknown; message?: unknown };
  const words = (v: unknown): v is string => typeof v === "string" && v !== "";
  if (typeof held_write === "string") held.push({ id: held_write, tool, ...(words(summary) && { summary }), ...(words(body) && { body }) });
  return { ...rest, message: HELD_FOR_CONFIRM };
}

/**
 * One tool call's result as the `tool` message's text: the tool's content, or `{ error }`. The writes run here, the
 * rest through the broker; a held write's id goes to `held`, not to the model.
 */
export async function runTool(broker: ToolBroker, allowed: ReadonlySet<string>, ctx: ToolCallContext, call: LLMToolCall, writes: readonly ChatWriteTool[], held: HeldInTurn[]): Promise<string> {
  const write = writes.find((w) => w.descriptor.name === call.name) ?? null;
  if (write === null && !allowed.has(call.name)) return JSON.stringify({ error: `${call.name} is not a read-only tool the chat may call.` });
  let args: unknown;
  try {
    args = call.arguments.trim() === "" ? {} : JSON.parse(call.arguments);
  } catch {
    return JSON.stringify({ error: "The arguments are not JSON." });
  }
  try {
    const r = write ? await write.call(args) : await broker.call(ctx, call.name, args);
    if (!r.ok) return JSON.stringify({ error: r.message });
    return JSON.stringify(write ? heldForModel(r.content ?? null, call.name, held) : r.content ?? null);
  } catch {
    return JSON.stringify({ error: `${call.name} failed.` });
  }
}
