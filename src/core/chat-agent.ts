// One chat turn (design 04-chat-agent): the owner's message, the model's tool calls, their results and the reply.
// The model is offered every read-only tool of the chat's broker (src/core/chat-agent-tools.ts) and nothing else; a
// call to any other name is refused without reaching the broker. Each tool result passes the EgressScanner
// (channel tool_result), then loses whatever looks like a secret (secret-guard.ts), before the model sees it, and the owner's message and each reply pass it (channel ui) before
// any of it is stored or returned; a finding stores no message and returns nothing (design 04-chat-commands). The
// turn's messages are stored in one append keyed by (session, seq), so a turn written twice is stored once. Every
// turn that called the model stores one spend row (`chat`, design 06-spend) under its own turn id, withheld and
// failed turns too, since their cost was spent; a failed turn takes no seq, so the spend key is never a seq.
// With a store that holds the task methods (chat.send passes the full store), the turn also offers add_task
// (chat-agent-tools.ts), with a plugin import too (chat.send passes one), plugins_import, and with a suggestion
// answerer too (chat.send binds one to suggestions.answer as the owner), suggestion_answer, and computer_goal, which only
// ever holds a goal run for the owner's confirm (design 05-computer-use), and with an appearance setter too (chat.send
// binds one to appearance.write as the owner), appearance_set (chat-appearance.ts): the chat's five writes; and with a
// write caller too (chat.send binds the registry's POST capabilities as the owner), call_write, which runs any POST
// capability under the permission mode but those of CHAT_DENIED; a reply that does not show a call_write refusal gets
// a line that does.
// chatTurn calls them itself, never through the read-only broker, with the turn's own ID, so add_task's task is
// `tk_<turn id>`; a reply that does not name the added task gets a line that does. Likewise a reply that does not
// name a file context_read answered (design 08-contexts) gets a `Source:` line naming its context and path.
// The owner's message may carry images (checked by chatImages): each one's text (imageText: its name and the
// printable text in its bytes) passes the scanner (channel ui) before any model call; one with a finding is withheld,
// never sent or stored, and the result names it. The rest go to the model after the text, in order, are stored with
// the user message, and each later turn of the session sends them again with that message.
// With `onText`, each provider call gets it, so the reply's text reaches the caller as the model writes it (and the
// line naming an added task after it); the pieces are unscanned, the caller scans them (chat.send, through the
// registry's stream). The turn's messages are still stored only when it ends, whole.
// A reply that names an item or task id the model was not given and the store does not hold (inventedIds,
// chat-reply.ts) is rejected: one more model call per turn, within the turn's token budget, gets it with feedback, then the
// turn answers CHAT_INVENTED_ID_NOTE. A rejected reply is never stored, and its invented id never reaches `onText`.
// With replace_last_turn (chat.send's Edit, design 04-chat-agent), the turn runs on the history before the session's
// newest user message and what follows its reply (a notice), and its answered append removes that message and its reply
// in the same write; a refused, failed or seq-taken turn removes nothing.
// With `signal` (chat.send's streamed run, aborted when its client disconnects), every model call gets it, and a turn
// aborted before its reply ends returns reason `stopped` as a result, never a thrown error: the loop makes no further
// model call, nothing is stored in the session, and its spend row still records the calls it made.
// With `digest` (chat.send's, for a question one read answers: src/core/chat-digest.ts), every model call of the turn gets it after
// the owner's message as a read already made, once the scanner (channel tool_result) finds nothing in it; it is never
// stored, and one with a finding is left out.
// Before each model call, the messages pass windowHistory (src/core/chat-history.ts): fitted into
// CHAT_HISTORY_BUDGET_TOKENS, with dropped turns replaced by a cheap-model summary whose cost the turn's spend adds.
// A turn that stops on too_many_steps or model_cut_off returns its trajectory (its scanned messages with their seqs),
// unless its message carried images, which are never kept for it, or page_capture sent a picture in it, or it replaced
// the last turn (an Edit, whose removal only an answered append makes); chat.send stores it on the turn's row.
// page_capture's picture (pages.capture's PNG) is scanned as the owner's images are (imageText, channel ui) and goes to the
// model as image input on a user message after that step's tool results, never into the session; a withheld one is named
// in images_withheld, after the owner's.
// A message whose text holds one schedule YAML block (schedule-yaml.ts) makes no model call: the block runs as one
// schedules.add through callWriteTool, which the permission gate holds for Confirm in every mode, under the ID
// `sch_<turn id>` (the same turn sent again stores nothing). The block is checked first by createSchedule on an empty
// dry store; one that fails, or a message with two blocks, makes no card and the reply gives the reason.
// continueChatTurn (chat.continue) resumes one through the same step loop with a fresh token budget: the
// stored tool results are the model's history and no stored call runs again, the writes keep the stopped turn's id
// (tk_<turn id>; pi_ and sa_<turn id>_<n> counted after the stored calls), and its spend is its own row, `<turn id>_c<n>` for the nth resume.

import type { ChatMessageRecord, ChatTrajectory, NewChatMessage } from "../interfaces/factory-store.js";
import type { LLMMessage } from "../shared/llm-provider.js";
import { imageText } from "./attachments.js";
import { type ChatImage } from "../shared/stores/attachments.js";
import type { AgentStep } from "./chat-steps.js";
import { clean, runSteps, toLLM } from "./chat-turn-loop.js";
import type { ChatDeps, ChatTurnResult } from "./chat-turn-types.js";
import { callWriteTool, canGate } from "./chat-agent-tools.js";
import { type ScheduleAdminStore, createSchedule } from "./schedule.js";
import { scheduleCard } from "./schedule-draft.js";
import { readScheduleYaml, scheduleBlocks } from "./schedule-yaml.js";
import type { Schedule } from "../shared/stores/schedule.js";
import type { Timestamp } from "../shared/types.js";

export { CHAT_DETAIL_MAX, type ChatDeps, type ChatFailure, type ChatStopped, type ChatTurnResult } from "./chat-turn-types.js";
export { CHAT_MAX_TOKENS, CHAT_MODEL_CLASS, CHAT_TURN_TOKEN_BUDGET, chatTools } from "./chat-turn-loop.js";

/** The index of the session's newest user message (the owner's), -1 when it has none. */
export const lastUserMessage = (history: readonly LLMMessage[]): number => history.findLastIndex((m) => m.role === "user");

/** The index after the turn that starts at `at`: past its reply, the first assistant message with no tool call. What follows (a notice) is not the turn's. */
function turnEnd(history: readonly LLMMessage[], at: number): number {
  const reply = history.findIndex((m, i) => i > at && m.role === "assistant" && !m.tool_calls?.length);
  return reply < 0 ? history.length : reply + 1;
}

/** Whether the session holds an owner message at `from` or later: a stopped turn whose messages start there no longer continues. A notice is no owner message. */
export const laterOwnerMessage = (history: readonly ChatMessageRecord[], from: number): boolean => history.some((m) => m.role === "user" && m.seq >= from);

/**
 * Runs one turn of `session_id` for the owner's `text` and `images` (checked already): stores its messages and returns
 * the reply, or why not. A message whose text is empty and whose every image is withheld sends nothing. With
 * `replace_last_turn`, the session's newest user message and its reply are left out of the model's history and
 * removed with the answered turn's append; a session with no user message is a seq_taken failure. The append takes the
 * session's next free seqs, so a message another writer stored during the turn stays, before the turn; only the same
 * message stored meanwhile (one turn sent twice) is a seq_taken failure. `onText` hears each
 * piece of the model's text as it is written. `signal` goes to every model call; aborted before the reply ends, the
 * turn answers reason stopped, makes no further model call and stores no message, but still its spend row.
 */
export async function chatTurn(
  d: ChatDeps, session_id: string, text: string, images: readonly ChatImage[] = [],
  opts: { replace_last_turn?: boolean; digest?: string; onText?: (piece: string) => void; onStep?: (step: AgentStep) => void; signal?: AbortSignal } = {},
): Promise<ChatTurnResult> {
  if (!(await clean(d.scanner, "ui", text))) return { ok: false, reason: "withheld" };
  const sent: ChatImage[] = [];
  const withheld: ChatImage[] = [];
  for (const image of images) ((await clean(d.scanner, "ui", imageText(image))) ? sent : withheld).push(image);
  const named = withheld.length > 0 ? { images_withheld: withheld.map((i) => i.name) } : {};
  if (text.trim() === "" && sent.length === 0) return { ok: false, reason: "withheld", ...named };
  const history = await d.store.listChatMessages(session_id);
  const seq = (history.at(-1)?.seq ?? -1) + 1;
  const replaced = opts.replace_last_turn ? lastUserMessage(history) : history.length;
  const after = opts.replace_last_turn ? turnEnd(history, replaced) : history.length;
  if (replaced < 0) return { ok: false, reason: "seq_taken", ...named };
  const turn_id = d.newTurnId();
  const turn: NewChatMessage[] = [{ seq, role: "user", content: text, ...(sent.length > 0 && { images: sent }) }];
  const block = sent.length === 0 && !opts.replace_last_turn ? await scheduleBlockTurn(d, turn_id, text) : null;
  if (block !== null) {
    const reply = block.reply;
    if (!(await clean(d.scanner, "ui", reply))) return { ok: false, reason: "withheld" };
    turn.push({ seq: seq + 1, role: "assistant", content: reply });
    return (await d.store.appendChatMessages(session_id, turn, { once_from: seq })) ? { ok: true, reply, cost_usd: null, ...(block.held && { held: [block.held] }) } : { ok: false, reason: "seq_taken" };
  }
  // The checked images are stored now, with no seq, so add_task can pass them by ID; the append gives them their seq, and a turn that stores no message removes them.
  if (sent.length > 0) await d.store.storeChatImages?.(session_id, sent);
  let stored = false;
  try {
    const result = await runSteps(d, session_id, turn_id, [...history.slice(0, replaced), ...history.slice(after)].map(toLLM), turn, opts, images.length === 0 && !opts.replace_last_turn ? 0 : null, turn_id);
    // The owner's withheld images first, then the pictures a tool took that the scan withheld (page_capture's).
    const all = [...(named.images_withheld ?? []), ...(result.images_withheld ?? [])];
    const names = all.length > 0 ? { images_withheld: all } : {};
    if (!result.ok) return { ...result, ...names };
    const old = history.slice(replaced, after);
    stored = await d.store.appendChatMessages(session_id, turn, { once_from: seq, ...(old.length > 0 && { replace: { from: old[0]!.seq, to: old.at(-1)!.seq } }) });
    return stored ? { ...result, ...names } : { ok: false, reason: "seq_taken", ...names };
  } finally {
    if (!stored && sent.length > 0) await d.store.dropChatImages?.(sent.map((i) => i.id));
  }
}

/** The store a schedule block is checked against: it holds nothing and stores nothing. */
const DRY_STORE: ScheduleAdminStore = {
  listSchedules: async () => [], listScheduleRuns: async () => [], updateSchedule: async () => false, deleteSchedule: async () => false, scheduleNow: () => "" as Timestamp,
  addSchedule: async (s) => s as unknown as Schedule,
};

/** The reply, and the held card, of a message holding schedule YAML; null when it holds none, or the turn cannot hold a write. */
async function scheduleBlockTurn(d: ChatDeps, turn_id: string, text: string): Promise<{ reply: string; held?: { id: string; tool: string; summary: string } } | null> {
  const blocks = scheduleBlocks(text);
  if (blocks.length === 0 || !d.writes || !canGate(d.store)) return null;
  if (blocks.length > 1) return { reply: "No schedule was drafted: one message takes one schedule block." };
  const read = readScheduleYaml(blocks[0]!);
  if (!read.ok) return { reply: `No schedule was drafted: ${read.reason}.` };
  const id = `sch_${turn_id}`;
  const checked = await createSchedule(DRY_STORE, id, read.fields, d.writes.owner, d.clock.now());
  if (!checked.ok) return { reply: `No schedule was drafted: ${checked.problem}.` };
  const tool = callWriteTool({ store: d.store, scanner: d.scanner, now: () => d.clock.now() }, d.writes, turn_id);
  const r = await tool.call({ id: "schedules.add", input: { ...read.input, id } });
  if (!r.ok) return { reply: `No schedule was added: ${r.message}` };
  const c = r.content as { outcome?: string; held_write?: string };
  if (c.outcome !== "held" || typeof c.held_write !== "string") return { reply: `Schedule ${id} was added.` };
  const card = scheduleCard(read.fields);
  return { reply: `${card}\nConfirm to add schedule ${id}, or Cancel.`, held: { id: c.held_write, tool: "call_write", summary: card } };
}

/**
 * Resumes the stopped turn `turn_id` of `session_id` from its stored `trajectory` (chat.continue, design
 * 04-chat-agent): the session's messages, then the trajectory's, are the model's history, with a fresh token budget; no stored tool call runs again. Its writes keep `turn_id` as their key, its spend row is `<turn id>_c<n>`.
 * Answered, it appends the trajectory's messages and the new ones; stopped again, it returns the longer trajectory.
 * A session with a later owner message is a seq_taken failure, calling no model; one stored while it runs stays, before the turn.
 */
export async function continueChatTurn(
  d: ChatDeps, session_id: string, turn_id: string, trajectory: ChatTrajectory, opts: { onText?: (piece: string) => void; onStep?: (step: AgentStep) => void; signal?: AbortSignal } = {},
): Promise<ChatTurnResult> {
  const history = await d.store.listChatMessages(session_id);
  if (trajectory.messages.length === 0 || laterOwnerMessage(history, trajectory.messages[0]!.seq)) return { ok: false, reason: "seq_taken" };
  const turn: NewChatMessage[] = trajectory.messages.map((m) => ({ ...m }));
  const continues = trajectory.continues + 1;
  const result = await runSteps(d, session_id, turn_id, history.map(toLLM), turn, opts, continues, `${turn_id}_c${continues}`);
  if (!result.ok) return result;
  return (await d.store.appendChatMessages(session_id, turn, {})) ? result : { ok: false, reason: "seq_taken" };
}

