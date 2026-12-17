// The chat turn runner (design 04-chat-agent): the one runner of chat.send and chat.continue, the coordinator send, the
// starters' limits and the Ask model's name. Split from chat.ts so work on the declarations does not touch it; it imports
// from chat-items.ts, which never imports this file.

import type { ChatDeps, ChatTurnResult } from "../../core/chat-agent.js";
import type { AgentStep } from "../../core/chat-steps.js";
import type { AppearanceInput } from "../../core/chat-appearance.js";
import type { SuggestionAnswerInput } from "../../core/chat-agent-tools.js";
import { type TextStream, callCapability, callWrite, refuse, registryWrite } from "../registry.js";
import { type ObjectSchema, array, integer, nullable, number, object, oneOf, optional, string } from "../schema.js";
import { SUGGESTIONS } from "./suggestions.js";
import { type Ctx, type ReadItem, ITEM_CARDS, itemCards, itemDetail, namedIn, shortOf } from "./chat-items.js";
import { SETUP_MISSING, isSetupMissing } from "../../shared/policy.js";
import { shown } from "../../core/chat-reply-words.js";

const OUTCOMES = ["answered", "refused", "failed"] as const;
type Outcome = (typeof OUTCOMES)[number];

/** A turn's result as chat.send's outcome and reason: withheld is a refusal, every other failure (stopped too) a failure. */
function outcomeOf(r: ChatTurnResult): { outcome: Outcome; reason: string | null; detail?: string } {
  if (r.ok) return { outcome: "answered", reason: null };
  if (r.reason === "withheld" && r.images_withheld !== undefined) return { outcome: "refused", reason: "images_withheld" };
  return { outcome: r.reason === "withheld" ? "refused" : "failed", reason: r.reason, ...(r.detail !== undefined && { detail: r.detail }) };
}

/** suggestions.list's rows schema: chat.send answers the rows its turn read with it, so the client types them as the page's. */
const SUGGESTION_ROWS = (SUGGESTIONS.find((c) => c.id === "suggestions.list")!.output as ObjectSchema<unknown>).fields.suggestions!;

/**
 * The suggestion rows the turn's suggestions.list reads returned (design 04-chat-agent): `call` passes every call_feature
 * read through and keeps each answered suggestions.list read's rows, one per id, the first read's order; and the items
 * its overview.brief, items.list and items.get reads returned, which the turn's item cards choose from (itemCards).
 */
function rowsRead(call: (id: string, input: unknown) => Promise<{ status: number; value: unknown }>) {
  const rows = new Map<string, Record<string, unknown>>();
  const items = new Map<string, ReadItem>();
  return {
    call: async (id: string, input: unknown) => {
      const r = await call(id, input);
      if (r.status === 200) {
        const v = r.value as { needs_you?: Record<"now" | "later", { items: BriefRow[] }>; items?: ListRow[]; item?: ListRow & { why?: { next_actor?: unknown } }; id?: unknown; title?: string | null; waiting?: unknown };
        const keep = (x: BriefRow | ListRow, merge: boolean, needs: boolean) => {
          const key = shortOf(x.id);
          if (!items.has(key)) items.set(key, { id: x.id, title: x.title, merge, needs });
        };
        if (id === "overview.brief") for (const x of [...(v.needs_you?.now.items ?? []), ...(v.needs_you?.later.items ?? [])]) keep(x, x.can_merge, true);
        if (id === "items.get" && v.item) keep(v.item, v.item.merge?.enabled === true, v.item.why?.next_actor === "human");
        if (id === "items.plan" && typeof v.id === "string") keep({ id: v.id, title: v.title ?? null }, false, v.waiting === true);
        if (id === "items.list") for (const x of v.items ?? []) keep(x, x.merge?.enabled === true, x.blocked_on === "human");
      }
      const read = id === "suggestions.list" && r.status === 200 ? (r.value as { suggestions?: Record<string, unknown>[] }).suggestions : undefined;
      for (const s of read ?? []) if (!rows.has(String(s.id))) rows.set(String(s.id), s);
      return r;
    },
    rows: () => [...rows.values()],
    /** The items the turn's overview.brief (Needs you) and items.list reads returned, each once, the first read's order. */
    items: () => [...items.values()],
  };
}

/** An error and its causes, outermost first (the LLM fallback chain wraps the last provider's error as the cause). */
function causes(err: unknown): unknown[] {
  const seen: unknown[] = [];
  for (let e = err; e !== undefined && !seen.includes(e) && seen.length < 8; e = e instanceof Error ? e.cause : undefined) seen.push(e);
  return seen;
}

/** The id fields of an overview.brief row (a short id, whether the owner may merge it now) and of an items.list row (the full id). */
interface BriefRow { id: string; title: string | null; can_merge: boolean }
interface ListRow { id: string; title: string | null; blocked_on?: unknown; merge?: { enabled?: unknown } | null }

/** A held write as its card shows it, with keep_going on a held chat.keep-going.start: the hours it asks for, null when over the cap
 *  (design 04-chat-agent; rules in src/core/chat-keep-going.ts). */
export const HELD = { id: string(), tool: string(), summary: optional(string()), body: optional(string()), keep_going: optional(object({ hours: nullable(number()) })) };

/** The POST capabilities call_write answers as no such feature: End now runs only from the owner's own click. */
const NOT_FROM_CHAT: readonly string[] = ["chat.keep-going.end"];

/** The Keep going rules, imported inside each run so scripts/gen-api.mjs never loads them. */
export const keepGoing = () => import("../../core/chat-keep-going.js");

/** chat.send's and chat.continue's answer. */
export const TURN_OUTPUT = object({
  turn_id: string(), session_id: string(), outcome: oneOf(OUTCOMES), reason: optional(string()), detail: optional(string()), reply: optional(string()),
  images_withheld: optional(array(string())), suggestions: optional(SUGGESTION_ROWS), items: optional(ITEM_CARDS), held: optional(array(object(HELD))),
  cost_usd: optional(nullable(number())), duration_ms: optional(integer()),
  steps: optional(array(object({ id: string(), label: string(), state: oneOf(["running", "done", "failed"] as const), ms: integer(), error: optional(string()) }))),
  timing: optional(object({
    model_calls: array(object({ start_ms: integer(), ms: integer() })), reads: array(object({ name: string(), start_ms: integer(), ms: integer() })), first_text_ms: optional(integer()),
  })),
});

export const NO_MODEL = "Chat is off: no model is configured (plugins.llm).";

type TurnOpts = { digest?: string; onText?: (piece: string) => void; onStep?: (step: AgentStep) => void; signal?: AbortSignal };

/**
 * The one turn runner of chat.send and chat.continue: builds the chat's broker (feature map, call_feature, page_capture, contexts),
 * its plugin import, suggestion answerer, appearance setter and POST capability caller (call_write) over the registry, and answers a function that runs `begin` (chat.send
 * starts the row; chat.continue resumed it already), then `run` with those deps, and ends the turn's row with its
 * outcome (and the trajectory of a stopped turn), never left running, and answers TURN_OUTPUT. With a `question`
 * (chat.send's text) that a read answers (chat-digest.ts readFor: the status, a setting, today's schedules), that read is made once the turn started and given to `run`.
 */
export async function turnRunner(
  c: Ctx, llm: NonNullable<NonNullable<NonNullable<Ctx["d"]["settings"]>["ask"]>["llm"]>, session_id: string, turn_id: string, begin: () => Promise<void>,
  run: (deps: ChatDeps, opts: TurnOpts) => Promise<ChatTurnResult>, question?: string, withMemory = true, keep = false,
) {
  const [{ CHAT_DETAIL_MAX }, { ChatToolBroker, chatCallContext, chatToolsOf },{ readFeatureMap }, { registryOf, trackTurn }, { Withholder }, { chatPluginImport }, { contextTools }, { effectiveContexts }, { isCredentialPath, redactText }, { readDigest, readFor }, { chatTimer }, { pageCaptureTool }] = await Promise.all([
    import("../../core/chat-agent.js"), import("../../core/chat-agent-tools.js"), import("../feature-map.js"), import("../index.js"),
    import("../../ui/withhold.js"), import("../../import/import-plugins.js"), import("../../core/contexts.js"), import("./contexts.js"),
    import("../../core/secret-guard.js"), import("../../core/chat-digest.js"), import("../../core/chat-timing.js"), import("../../core/chat-tool-call.js"),
  ]);
  const store = c.d.store;
  const registry = registryOf(c.d);
  const w = new Withholder(c.d.scanner);
  const contexts = c.d.settings?.contexts;
  const on = contexts ? (await effectiveContexts(c.d)).on : [];
  const read = rowsRead((id, input) => callCapability(registry, c.d, id, input, w));
  const served = new ChatToolBroker([
    ...chatToolsOf((p) => readFeatureMap(registry, p), read.call, () => c.d.clock.now()), pageCaptureTool(read.call), ...(contexts ? contextTools(on, contexts.reader, c.d.scanner) : []),
  ]);
  const plugins = chatPluginImport((body) => registryWrite(registry, c.d, "/api/v1/plugins/import", body, w));
  const owner = c.d.commands?.actor;
  const suggestions = owner ? { owner, answer: (input: SuggestionAnswerInput) => callWrite(registry, c.d, "suggestions.answer", input, owner) } : undefined;
  const appearance = owner ? { owner, set: (input: AppearanceInput) => callWrite(registry, c.d, "appearance.write", input, owner) } : undefined;
  const writes = owner ? {
    owner,
    declared: (id: string) => {
      const cap = registry.capabilities.find((x) => x.id === id && x.method === "POST");
      // A permission "source" route is the machine's, never the chat's, and End now is the owner's own click: each answers as no such feature.
      return cap && cap.permission !== "source" && !NOT_FROM_CHAT.includes(cap.id) ? { reversible: cap.reversible === true, without_asking: cap.without_asking === true } : null;
    },
    // A credential file reads as missing here too (projects.read-file takes a path).
    call: async (id: string, input: Record<string, unknown>) =>
      typeof input.path === "string" && isCredentialPath(input.path) ? { status: 404, value: { error: "No such file." } } : callWrite(registry, c.d, id, input, owner),
  } : undefined;
  const remember = owner ? { owner, remember: (input: { pushback: string; turn_id: string }) => callWrite(registry, c.d, "rules.remember", input, owner) } : undefined;
  const memory = async () => (await import("../../core/chat-memory.js")).readChatMemory(() => read.call("rules.list", {}), (n) => store.recentDecisions(n));
  const turn = async (text: TextStream | undefined, signal: AbortSignal | undefined, drained: () => boolean) => {
    const started = c.d.clock.now().getTime();
    const timer = chatTimer(c.d.clock);
    let result: ChatTurnResult | null = null;
    const finished: AgentStep[] = [];
    let thrown = "";
    let setupMissing = false;
    let guarded: { broker: ChatDeps["broker"]; end(): void } | null = null; // each tool call passes the session's passport (design 04-chat-agent)
    try {
      guarded = c.d.settings?.chat_passport ? await c.d.settings.chat_passport(chatCallContext(session_id).run_id, served) : null;
      const deps: ChatDeps = { store, llm: timer.llm(llm), broker: timer.broker(guarded?.broker ?? served), scanner: c.d.scanner, clock: c.d.clock, newTurnId: () => turn_id, plugins, project: async () => (await c.d.settings?.resolveProject())?.key ?? null, ...(suggestions && { suggestions }), ...(appearance && { appearance }), ...(writes && { writes }), ...(remember && { remember }), ...(withMemory && { memory }) };
      const ask = question === undefined ? null : readFor(question);
      const digest = ask === null ? null : await timer.read(ask.id, () => readDigest(read.call, c.d.clock.now(), ask));
      result = await run(deps, { ...(digest !== null && { digest }), ...(text && { onText: timer.onText((piece) => text.write(piece)) }), onStep: (step: AgentStep) => {
        if (step.state !== "running") finished.push(step);
        if (text) void text.step(step);
      }, ...(signal && { signal }) });
    } catch (err) {
      // A thrown error ends the row too: failed, reason "error", never left running. Its message is the detail
      // when the scan finds nothing in it. A missing model credential (code setup_missing, which the LLM fallback chain
      // keeps as the error's cause) is its own reason, setup_missing, with no detail.
      setupMissing = causes(err).some(isSetupMissing);
      thrown = (err instanceof Error ? err.message : String(err)).trim();
    } finally { guarded?.end(); }
    // A finding in the streamed text ends the turn as withheld, as a finding in the reply does.
    if (text && (await text.end()) && result !== null) result = { ok: false, reason: "withheld", ...(result.images_withheld && { images_withheld: result.images_withheld }) };
    // Scanned whole, then cut: a cut first could leave the part of a secret no scan knows.
    const thrownDetail = thrown !== "" && (await c.d.scanner.scan("ui", thrown)).clean ? { detail: (await redactText(c.d.scanner, thrown)).slice(0, CHAT_DETAIL_MAX) } : {};
    // A turn the drain aborted ends restarted, and its question is kept with no reply (chat.send only: chat.continue's is stored).
    const cut = drained() && result !== null && !result.ok && result.reason === "stopped";
    const seq = cut && question !== undefined && keep ? ((await store.listChatMessages(session_id)).at(-1)?.seq ?? -1) + 1 : -1;
    if (seq >= 0) await store.appendChatMessages(session_id, [{ seq, role: "user", content: question! }], { once_from: seq });
    const { outcome, reason, detail } = cut ? { outcome: "failed" as const, reason: "restarted", detail: undefined }
      : result === null
        ? setupMissing ? { outcome: "failed" as const, reason: SETUP_MISSING } : { outcome: "failed" as const, reason: "error", ...thrownDetail }
        : outcomeOf(result);
    const trajectory = result !== null && !result.ok ? result.trajectory : undefined;
    const withheld = result?.images_withheld;
    const rows = result?.ok ? read.rows() : [];
    const held = result?.ok && result.held ? await (await keepGoing()).withKeepGoingCards(store, result.held) : undefined;
    const built = result?.ok ? result.built : undefined;
    // A card that cannot be built leaves the cards out, never the reply; only an answered turn builds them.
    const items = result?.ok ? await itemCards(read.items(), [...(result.shown ?? []), ...namedIn(result.reply, read.items())], (id) => itemDetail(c, id)).catch(() => undefined) : undefined;
    const shownIds = items ? [...items.cards.map((card) => card.id), ...(items.bulk?.rows.map((r) => r.id) ?? [])] : undefined;
    // The item build_change started belongs to the turn, whether or not a card could be built.
    const item_ids = built === undefined ? shownIds : [...new Set([...(shownIds ?? []), built])];
    await store.finishChatTurn(turn_id, outcome, reason, trajectory, item_ids);
    const ended = c.d.clock.now().getTime();
    return {
      turn_id, session_id, outcome, ...(reason !== null && { reason }), ...(detail !== undefined && { detail }), ...(result?.ok && { reply: shown(result.reply, { items: items !== undefined, card: items !== undefined || held !== undefined || rows.length > 0 }) }),
      ...(withheld !== undefined && { images_withheld: withheld }), ...(rows.length > 0 && { suggestions: rows }), ...(items && { items }), ...(held !== undefined && { held }),
      ...(result?.ok && { cost_usd: result.cost_usd, duration_ms: ended - started }),
      ...(result?.ok && finished.length > 0 && { steps: finished }),
      timing: timer.timing,
    };
  };
  return async (text?: TextStream, clientSignal?: AbortSignal) => {
    await begin();
    const drain = new AbortController(), release = trackTurn(() => drain.abort());
    return turn(text, clientSignal ? AbortSignal.any([clientSignal, drain.signal]) : drain.signal, () => drain.signal.aborted).finally(release);
  };
}

/** chat.send to the coordinator (design 05-coordinator): the owner's line is stored in the Factory thread; the controller's coordinator answers it there. */
export async function sendToCoordinator(c: Ctx, text: string) {
  const [{ randomUUID }, { FACTORY_THREAD }, { postToThread }] = await Promise.all([import("node:crypto"), import("../../shared/stores/chat.js"), import("../../core/factory-thread.js")]);
  if (text.trim() === "") return refuse(400, "Nothing was sent: the message has no text.");
  if (!(await c.d.scanner.scan("ui", text)).clean) return refuse(400, "The message was withheld: it looks like it holds a secret.");
  await postToThread(c.d.store, [{ role: "user", content: text }]);
  return { turn_id: `ct_${randomUUID()}`, session_id: FACTORY_THREAD, outcome: "answered" as const };
}

/** chat.starters: at most STARTERS_EACH rows of each source; it looks through the SUGGESTIONS_READ newest suggestions. */
export const STARTERS_EACH = 2, SUGGESTIONS_READ = 100;
/** The items.list row fields chat.starters reads (src/ui/api.ts items). */
export interface StarterItem { id: string; title: string | null; item_phase: string; blocked_on: string | null; updated_at: string; reason_code?: string | null }

/**
 * The Ask model's name as the config file gives it to the one selected Model plugin: the plugin's own models, else the
 * file's `models`. Null when nothing names it, or when several plugins are selected, since any of them may answer.
 */
export async function askModel(c: Ctx): Promise<string | null> {
  const settings = c.d.settings;
  if (!settings?.ask?.llm) return null;
  const [{ settingsSources }, { CHAT_MODEL_CLASS }] = await Promise.all([import("../../ui/capabilities-api.js"), import("../../core/chat-agent.js")]);
  const selected = (await settingsSources(settings)).providers.filter((p) => p.interface === "llm" && p.selected);
  if (selected.length !== 1) return null;
  const models = selected[0]!.models ?? (settings.base.file.models as Readonly<Record<string, string>> | undefined);
  return models?.[CHAT_MODEL_CLASS] ?? null;
}

