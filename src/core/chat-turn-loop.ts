// The step loop of a chat turn (design 04-chat-agent), called by chatTurn and continueChatTurn in chat-agent.ts.

import type { EgressChannel, EgressScanner } from "../shared/egress-scanner.js";
import type { ChatTurnPhase, NewChatMessage } from "../interfaces/factory-store.js";
import type { LLMMessage, LLMResponse } from "../shared/llm-provider.js";
import type { ToolBroker, ToolDescriptor } from "../shared/tool-broker.js";
import { type ToolPicture, chatCallContext } from "./chat-agent-tools.js";
import { imageText } from "./attachments.js";
import { digestMessages, namingMergedTotal } from "./chat-digest.js";
import { windowHistory } from "./chat-history.js";
import { CHAT_INVENTED_ID_NOTE, addedIn, contextFile, idGate, inventedIdFeedback, inventedIds, namingAdded, namingOpen, namingRefused, namingSources, resultsOf } from "./chat-reply.js";
import { CHAT_SYSTEM } from "./chat-system.js";
import { type AgentStep, errorOf, failedLabel, stepLabel } from "./chat-steps.js";
import { type HeldInTurn, SHOW_CARDS, runTool, showCardsTool, takePicture, toolPhase } from "./chat-tool-call.js";
import { type ChatDeps, type ChatTurnResult, CHAT_DETAIL_MAX } from "./chat-turn-types.js";
import { addedLine, builtIn, makeWriteTools, openLines, refusedLines } from "./chat-write-tools.js";
import { redactDeep, redactMessage, redactText } from "./secret-guard.js";
import { utcDay } from "./spend.js";

/** The output tokens of one chat model call; a call without usage counts this many toward the turn's budget. */
export const CHAT_MAX_TOKENS = 4096;
/** The tokens (input plus output of its calls and summaries) a turn spends before it stops on too_many_steps. */
export const CHAT_TURN_TOKEN_BUDGET = 300000;
/** The model class a chat turn calls: chat.mode names its model. */
export const CHAT_MODEL_CLASS = "standard";

/** A provider answer that did not end as the turn's failure, with the provider's error text when it is clean. */
async function modelFailure(scanner: EgressScanner, stop: "max_tokens" | "refused" | "error", text: string): Promise<ChatTurnResult> {
  if (stop === "refused") return { ok: false, reason: "model_refused" };
  if (stop === "max_tokens") return { ok: false, reason: "model_cut_off" };
  // Scanned whole, then cut: a cut first could leave the part of a secret no scan knows.
  const whole = text.trim(), detail = whole !== "" && (await clean(scanner, "ui", whole)) ? (await redactText(scanner, whole)).slice(0, CHAT_DETAIL_MAX) : "";
  return { ok: false, reason: "model_error", ...(detail !== "" && { detail }) };
}

/** The tools a chat turn offers: every read-only tool of the broker, in its order. */
export const chatTools = (broker: ToolBroker): ToolDescriptor[] => broker.allTools().filter((t) => t.read_only);

export const clean = async (scanner: EgressScanner, channel: EgressChannel, content: string): Promise<boolean> =>
  (await scanner.scan(channel, content)).clean;

/** A stored message as the model gets it: its images as image input (type and bytes only). */
export const toLLM = ({ role, content, tool_calls, tool_call_id, images }: LLMMessage): LLMMessage => ({
  role, content, ...(tool_calls && { tool_calls }), ...(tool_call_id !== undefined && { tool_call_id }),
  ...(images?.length && { images: images.map(({ media_type, data }) => ({ media_type, data })) }),
});

/**
 * The step loop of a turn (chatTurn and continueChatTurn): model calls on `before` and `turn` until the turn's tokens reach CHAT_TURN_TOKEN_BUDGET,
 * pushing each new message onto `turn`, then the turn's spend row under `spend_key`. Stopped on too_many_steps or
 * model_cut_off with `continues` not null and no picture sent, the result carries the trajectory (`turn` without images).
 * A tool's picture (takePicture) is scanned like an owner image and sent on a user message after its step's tool results,
 * never pushed onto `turn`; a withheld one is named in images_withheld. Stores no message.
 */
export async function runSteps(
  d: ChatDeps, session_id: string, turn_id: string, before: LLMMessage[], turn: NewChatMessage[],
  opts: { digest?: string; onText?: (piece: string) => void; onStep?: (step: AgentStep) => void; signal?: AbortSignal }, continues: number | null, spend_key: string,
): Promise<ChatTurnResult> {
  const { onText, onStep, signal } = opts;
  const digest = opts.digest !== undefined && (await clean(d.scanner, "tool_result", opts.digest)) ? await Promise.all(digestMessages(opts.digest).map((m) => redactMessage(d.scanner, m))) : [];
  const seq = turn[0]!.seq;
  const earlier = await Promise.all(before.map((m) => redactMessage(d.scanner, m)));
  turn.splice(0, turn.length, ...(await Promise.all(turn.map((m) => redactMessage(d.scanner, m)))));
  const offered = chatTools(d.broker);
  const allowed = new Set(offered.map((t) => t.name));
  // The gate's deps: the store, the leak scanner and the injected clock, which the permission window is read at.
  const gate = <S extends object>(store: S) => ({ store, scanner: d.scanner, now: () => d.clock.now() });
  // A resumed turn's counted keys start after the calls its trajectory already made, so no write key is reused.
  const made = (name: string) => turn.flatMap((m) => m.tool_calls ?? []).filter((c) => c.name === name).length;
  const resumedAdd = addedIn(turn);
  const offeredWrites = await makeWriteTools({ d, turn_id, session_id, before, turn, made, resumed: resumedAdd });
  let writes = offeredWrites.flatMap(({ entry, tool }) => (tool ? [{ tool, phase: entry.phase }] : []));
  // The memory block, read once per turn; a block the scanner flags is left out.
  const block = d.memory ? await d.memory() : "";
  const system = block !== "" && (await clean(d.scanner, "tool_result", block)) ? `${CHAT_SYSTEM}\n\n${block}` : CHAT_SYSTEM;
  // show_cards names the items the reply gets cards for; a resumed turn keeps the ids its earlier calls named.
  const cards = showCardsTool(turn.flatMap((m) => m.tool_calls ?? []).filter((c) => c.name === SHOW_CARDS).flatMap((c) => { try { const ids = (JSON.parse(c.arguments) as { ids?: unknown }).ids; return Array.isArray(ids) ? ids.filter((i): i is string => typeof i === "string") : []; } catch { return []; } }));
  const toolsNow = () => [...offered, ...writes.map((w) => w.tool.descriptor), cards.descriptor].map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema }));
  const ctx = chatCallContext(session_id);
  // The phase on the turn's row (chat.turns): a fixed word, written only while the row runs; chat.send clears it at the end.
  const phase = async (p: ChatTurnPhase | null): Promise<void> => {
    if (p !== null) await d.store.setChatTurnPhase?.(turn_id, p);
  };

  const usage = { tokens: 0, cost_usd: 0 as number | null };
  const read = new Map<string, string>(); // context files context_read answered: "<context>: <path>" → path
  for (const { call, content } of resultsOf(turn)) {
    const file = contextFile(call, content);
    if (file) read.set(`${file.context}: ${file.path}`, file.path);
  }
  const held: HeldInTurn[] = [];
  let result: ChatTurnResult = { ok: false, reason: "too_many_steps" };
  const stopped: ChatTurnResult = { ok: false, reason: "stopped" };
  const summaries = new Map<number, string>();
  // page_capture's pictures: those of the running step, then each step's on its user message, keyed by the turn index it follows the tool results at.
  const sentNow: ToolPicture[] = [];
  const pictures = new Map<number, LLMMessage[]>();
  const picturesWithheld: string[] = [];
  let picturesSent = 0;
  // The rejected reply and the feedback on it, for the next call only; undefined until the turn's one retry.
  let feedback: LLMMessage[] | undefined;
  const spent = (u: LLMResponse["usage"] | undefined): void => {
    if (!u) {
      usage.tokens += CHAT_MAX_TOKENS;
      usage.cost_usd = null;
      return;
    }
    usage.tokens += u.input_tokens + u.output_tokens;
    usage.cost_usd = usage.cost_usd === null || u.cost_usd === null ? null : usage.cost_usd + u.cost_usd;
  };
  while (usage.tokens < CHAT_TURN_TOKEN_BUDGET) {
    if (signal?.aborted) {
      result = stopped;
      break;
    }
    await phase("writing");
    const windowed = await windowHistory(d.llm, [...earlier, ...turn.slice(0, 1).map(toLLM), ...digest, ...turn.slice(1).flatMap((m, k) => [toLLM(m), ...(pictures.get(k + 2) ?? [])])], summaries, signal);
    if (windowed.usage) spent(windowed.usage);
    const messages = [...windowed.messages, ...(feedback?.splice(0) ?? [])];
    // What the model was given, the conversation too: an id in it is not invented. Its own words in this turn do not count.
    const known = [system, ...[...earlier, ...digest, ...turn.filter((m) => m.role !== "assistant")].map((m) => m.content)].join("\n");
    const stream = onText && idGate(known, onText);
    let r: LLMResponse;
    try {
      r = await d.llm.complete({ model_class: CHAT_MODEL_CLASS, system, messages, tools: toolsNow(), max_tokens: CHAT_MAX_TOKENS, effort: "low", data_env: "test", ...(stream && { onText: stream.write }), ...(signal && { signal }) });
    } catch (err) {
      // An aborted call throws: the abort is the turn's result, not its error. It reported no usage, so the
      // turn's cost is unknown (null), as for any call that reports none.
      if (!signal?.aborted) throw err;
      usage.cost_usd = null;
      result = stopped;
      break;
    }
    // A main call that reports no tokens counts as CHAT_MAX_TOKENS, so the budget always runs out.
    spent(r.usage && r.usage.input_tokens + r.usage.output_tokens > 0 ? r.usage : undefined);
    if (signal?.aborted) {
      result = stopped;
      break;
    }
    if (r.stop_reason !== "end") {
      result = await modelFailure(d.scanner, r.stop_reason, r.text);
      break;
    }
    const calls = r.tool_calls ?? [];
    // What the model writes: its text, and each call's arguments before the call runs (a task, a write, a search).
    const written = [r.text, ...calls.map((c) => c.arguments)].filter((s) => s !== "");
    if (!(await Promise.all(written.map((s) => clean(d.scanner, "ui", s)))).every(Boolean)) {
      result = { ok: false, reason: "withheld" };
      break;
    }
    if (calls.length === 0) {
      const invented = await inventedIds(r.text, known, d.store);
      if (invented.length === 0) stream?.flush();
      else if (stream?.wrote()) onText?.("\n\n");
      if (invented.length > 0 && feedback === undefined) {
        feedback = [{ role: "assistant", content: r.text }, { role: "user", content: inventedIdFeedback(invented) }];
        // A turn that made a write makes no more in its retry, so none is made twice.
        if (turn.some((m) => m.tool_calls?.some((c) => writes.some((w) => w.tool.descriptor.name === c.name)))) writes = [];
        continue;
      }
      const text = invented.length > 0 ? CHAT_INVENTED_ID_NOTE : r.text;
      if (invented.length > 0) onText?.(text);
      const started = builtIn(offeredWrites, resumedAdd);
      const reply = namingRefused(namingSources(namingOpen(namingAdded(namingMergedTotal(text, digest.length > 0 ? opts.digest : undefined), addedLine(offeredWrites, resumedAdd)), openLines(offeredWrites)), read), refusedLines(offeredWrites));
      if (onText && reply.length > text.length && reply.startsWith(text)) onText(reply.slice(text.length));
      turn.push({ seq: seq + turn.length, role: "assistant", content: reply });
      result = { ok: true, reply, cost_usd: usage.cost_usd, ...(held.length > 0 && { held }), ...(started !== null && { built: started.id }), ...(cards.shown().length > 0 && { shown: cards.shown() }) };
      break;
    }
    stream?.flush();
    turn.push({ seq: seq + turn.length, role: "assistant", content: r.text, tool_calls: calls });
    let withheld = false;
    for (const call of calls) {
      await phase(toolPhase(call, allowed, [...writes, { tool: cards, phase: "reading" as const }]));
      const began = d.clock.now().getTime();
      const step = (s: Omit<AgentStep, "id" | "ms">) => ({ id: call.id, ms: d.clock.now().getTime() - began, ...s });
      onStep?.(step({ label: stepLabel(call), state: "running" }));
      // A picture (page_capture's) is taken out first: its bytes are scanned as the owner's images are, never as text.
      const taken = takePicture(call, await runTool(d.broker, allowed, ctx, call, [...writes.map((w) => w.tool), cards], held));
      const shown = taken.picture !== undefined && (await clean(d.scanner, "ui", imageText(taken.picture)));
      if (taken.picture && shown) sentNow.push(taken.picture);
      else if (taken.picture) picturesWithheld.push(taken.picture.name);
      const raw = taken.text(shown);
      if (!(await clean(d.scanner, "tool_result", raw))) {
        withheld = true;
        break;
      }
      const error = errorOf(raw);
      const finished = step(error === undefined ? { label: stepLabel(call, JSON.parse(raw)), state: "done" } : { label: failedLabel(call), state: "failed", error: (await redactText(d.scanner, error)).slice(0, CHAT_DETAIL_MAX) });
      onStep?.(finished);
      // The one place every tool result passes, errors too: the model, the store and the page get it without what looks like a secret.
      const content = JSON.stringify(await redactDeep(d.scanner, JSON.parse(raw)));
      const file = contextFile(call, content);
      if (file) read.set(`${file.context}: ${file.path}`, file.path);
      turn.push({ seq: seq + turn.length, role: "tool", content, tool_call_id: call.id });
    }
    if (withheld) {
      result = { ok: false, reason: "withheld" };
      break;
    }
    // The step's pictures go to the model on one user message after its tool results, in call order: never into `turn`, so never stored.
    if (sentNow.length > 0) {
      pictures.set(turn.length, [{ role: "user", content: `The pictures page_capture took, in call order: ${sentNow.map((p) => p.name).join(", ")}.`, images: sentNow.map(({ media_type, data }) => ({ media_type, data })) }]);
      picturesSent += sentNow.length;
      sentNow.length = 0;
    }
  }

  await d.store.recordChatSpend({ turn_id: spend_key, session_id, day: utcDay(d.clock.now().getTime()), cost_usd: usage.cost_usd, tokens: usage.tokens });
  if (picturesWithheld.length > 0) result = { ...result, images_withheld: picturesWithheld };
  // A turn that sent a picture keeps no trajectory, as one whose message carried images: a resume could not send it again.
  if (result.ok || (result.reason !== "too_many_steps" && result.reason !== "model_cut_off") || continues === null || picturesSent > 0) return result;
  return { ...result, trajectory: { messages: turn.map(({ images: _images, ...m }) => m), continues } };
}
