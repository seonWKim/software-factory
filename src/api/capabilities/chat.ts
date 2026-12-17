// The chat capabilities (design 04-chat-agent, 09-api-registry): chat.send runs one chat turn (src/core/chat-agent.ts)
// with the Ask model (settings.ask.llm, as schedules.draft uses) and the chat's read-only broker: the feature map and
// call_feature, bound to callCapability over the same registry, so the chat reads every GET capability's live data;
// its plugins_import (chatPluginImport, src/import/import-plugins.ts), suggestion_answer, appearance_set and call_write are
// bound to the same registry's writes (registryWrite, callWrite) as the owner's user ID (none: not offered);
// chat.transcript reads a session's stored messages (with each one's images and item cards); chat.turns lists recent turns,
// each with its session's preview. Only chat.send writes: one controller_chat_turns row per turn, running at its start, then
// answered, refused or failed. With no Ask model chat.send refuses (503) and stores nothing. chat.send takes up to 5 images
// with the text (design 04-chat-agent), checked by core/attachments.ts chatImages; replace_last_turn (the page's Edit) drops
// the session's newest owner turn with the answered one; chat.image answers one image's bytes. Code outside src/api/ is
// imported inside each run, so scripts/gen-api.mjs never loads it.
// A Needs-you decision in the chat (design 04-chat-commands, 09-dashboard-chat): chat.decision reads the decision of the item
// the chat is opened on (?item=) from the item detail (src/ui/api.ts), chat.command sends a button press, a reply or a
// proposal's Confirm all and Cancel through itemCommandSend (src/ui/commands.ts), and chat.mode reads the stored permission_mode.
// chat.send with stream: true answers, after the same refusals as plain JSON, newline-delimited events (design 04-chat-agent):
// the reply's text as the model writes it, scanned by the registry with a held-back tail, then one done event with the answer
// chat.send gives without it. A scan finding ends the text and the done event answers refused (withheld). A client that
// disconnects before the done event aborts the run's signal: the turn stops, its row ends failed (stopped), no message is stored.
// The context folders (design 08-contexts): chat.send adds context_search and context_read to its broker at each send, over
// the effective contexts that are on (contexts.ts effectiveContexts), so a change needs no restart; with none on it offers neither.
// chat.starters reads what the empty chat offers: what needs the owner, new suggestions and recent open items.
// chat.continue (design 04-chat-agent) resumes a turn that stopped on too_many_steps or model_cut_off from its stored trajectory,
// under the same turn id and turn runner (turnRunner) as chat.send: its refusals (404, 409, 503) call no model and change no row.

import { type Declared, declare, refuse, streamed } from "../registry.js";
import { array, boolean, bytes, integer, jsonObject, nullable, number, object, oneOf, optional, string } from "../schema.js";
import { HELD, NO_MODEL, STARTERS_EACH, SUGGESTIONS_READ, type StarterItem, TURN_OUTPUT, askModel, keepGoing, sendToCoordinator, turnRunner } from "./chat-turn.js";
import { CHAT_PREVIEW_MAX, decisionOf, itemDetail, previewOf, withItems } from "./chat-items.js";

/** chat.send's largest body: 5 images of 5 MB as base64 (4/3 larger) and the text around them (core/attachments.ts
 *  MAX_CHAT_IMAGES and MAX_IMAGE_BYTES, which refuse each image by name; this only stops a body too large to read). */
export const CHAT_SEND_MAX_BODY = 5 * Math.ceil((5 * 1024 * 1024 * 4) / 3) + 1024 * 1024;

/** chat.turns' answer when no limit is given. */
export const CHAT_TURNS_LIMIT = 50;

/** The running Keep going window, or null (design 04-chat-agent). */
const KEEP_GOING_WINDOW = nullable(object({ id: string(), ends_at: string() }));

/** A Keep going rule's answer, its refusal as the capability's refusal. */
const answered = <T extends object>(r: T | { status: number; error: string }) => ("status" in r ? refuse(r.status, r.error) : r);

export const CHAT: readonly Declared[] = [
  declare({
    id: "chat.send", area: "chat",
    description: "Send the owner's message to the chat and run one turn with the Ask model; no session_id starts a new session. "
      + "It may carry up to 5 images (name and base64 bytes; png, jpeg, gif or webp, 5 MB or less each), with or without text; the model reads them after the text, in order. "
      + "A sixth image, another type or a larger file refuses the whole message (400) naming the file. An image the leak scanner flags is not sent: images_withheld names it. "
      + "A withheld turn answers no reply; a failed model call answers the provider's own words in detail; a missing model credential answers reason setup_missing with no detail. "
      + "replace_last_turn true (the page's Edit) replaces the session's newest owner message and its reply: the turn runs without them, and only an answered turn removes them "
      + "and their images, in the same write that stores it; a refused or failed turn removes nothing. It needs a session_id whose session has an owner message (400 otherwise, nothing stored); spend rows are kept. "
      + "A session_id of a chat the owner removed (chats.remove) is a 409: nothing is stored and no model is called. "
      + "With stream true it answers newline-delimited events (application/x-ndjson): text events with the reply as it is written, after the leak scan, "
      + "then one done event whose answer is this output; the refusals before the turn (503, 409, 400) stay plain JSON, and a scan finding ends the text and answers refused. "
      + "A streamed send whose client disconnects before the reply ends is stopped: no further model call, outcome failed, reason stopped, no message stored (its spend row is kept). "
      + "A turn still running when the server drains (a deploy) gets up to the drain timeout to answer, then ends failed with reason restarted: a drained turn keeps the question in its session, with no reply. "
      + "A plain JSON send runs to its end whether or not the client stays. "
      + "target coordinator (or a message that starts with \"Coordinator,\" in the Factory thread, session_id cs_factory) stores the message in the Factory thread and runs no Ask model: "
      + "the coordinator answers it on its next controller tick, its reply, progress lines and questions (with their options as buttons) landing in the same thread (coordinator.answer answers a question); "
      + "the turn answers outcome answered with no reply, and the message is withheld (400) when the scan flags it. Any other message in the Factory thread is a 400. "
      + "An answered turn whose call_feature read suggestions.list answers suggestions: the rows those reads returned, as suggestions.list gives them (absent when it read none). "
      + "An answered turn whose reply names items that its overview.brief or items.list reads returned, by short id or title, answers items: bulk, one card for two or more of them that the owner may merge (the command merge and a row per item), and cards, one for each other one that waits for the owner (id, title, why, in_short, evidence and the item's commands, merge among them). They are built from the store's rows, never from the reply's text; the owner's click sends each command through chat.command, and reading them sends nothing (absent when there is none). "
      + "An answered turn that held writes for the owner's Confirm answers held: each held write's id, the chat tool that held it and, for a task, a desktop goal or a plugin import, a summary of what it holds in the owner's words (absent when it held none), and for a change or a task its body, what will change; chat.held answers each. "
      + "An answered turn answers cost_usd (what its model calls cost in US dollars, null when one reported no cost) and duration_ms (from the turn's start to its answer); a refused or failed turn carries neither. "
      + "timing says where the time went, in milliseconds from the turn's start: each model call, each read (the status digest's too) and, when streamed, the model's first text. memory (default true) adds a short block of the promoted rules (rules.list) and the owner's last decisions to the turn's prompt; false adds no block and reads none.",
    permission: "owner", method: "POST", path: "/api/v1/chat/send", max_body: CHAT_SEND_MAX_BODY, streams: true,
    input: object({
      session_id: optional(string()), text: string(), images: optional(array(object({ name: string(), data: bytes() }))),
      replace_last_turn: optional(boolean()), stream: optional(boolean()), memory: optional(boolean()), target: optional(oneOf(["coordinator"] as const)),
    }),
    output: TURN_OUTPUT,
    run: async (c, i) => {
      const [{ FACTORY_THREAD }, { COORDINATOR_ADDRESS }] = await Promise.all([import("../../shared/stores/chat.js"), import("../../core/factory-thread.js")]);
      if (i.target === "coordinator" || (i.session_id === FACTORY_THREAD && COORDINATOR_ADDRESS.test(i.text))) return sendToCoordinator(c, i.text);
      if (i.session_id === FACTORY_THREAD) return refuse(400, "The Factory thread is the coordinator's: start the message with \"Coordinator,\" or choose the Coordinator target.");
      if (i.session_id !== undefined && (await c.d.store.isChatRemoved(i.session_id))) return refuse(409, "This chat was removed. Start a new chat.");
      const llm = c.d.settings?.ask?.llm ?? null;
      if (llm === null) return refuse(503, NO_MODEL);
      const [{ randomUUID }, { chatTurn, lastUserMessage }, { chatImages }, { ANONYMOUS_USER }] = await Promise.all([
        import("node:crypto"), import("../../core/chat-agent.js"), import("../../core/attachments.js"), import("../../core/authorize.js"),
      ]);
      const checked = chatImages(i.images ?? [], c.d.commands?.actor ?? ANONYMOUS_USER, randomUUID);
      if ("refuse" in checked) return refuse(400, checked.refuse);
      if (i.text.trim() === "" && checked.images.length === 0) return refuse(400, "Nothing was sent: the message has no text and no image.");
      const store = c.d.store;
      const replace = i.replace_last_turn === true;
      if (replace && (i.session_id === undefined || lastUserMessage(await store.listChatMessages(i.session_id)) < 0)) {
        return refuse(400, "Nothing was replaced: replace_last_turn needs a session with a message of yours.");
      }
      const session_id = i.session_id ?? `cs_${randomUUID()}`;
      const turn_id = `ct_${randomUUID()}`;
      const turn = await turnRunner(c, llm, session_id, turn_id, async () => {
        await store.startChatTurn(turn_id, session_id);
      }, (deps, o) => chatTurn(deps, session_id, i.text, checked.images, { replace_last_turn: replace, ...o }), i.text, i.memory !== false, !replace);
      return i.stream === true ? streamed(turn) : turn();
    },
  }),
  declare({
    id: "chat.continue", area: "chat",
    description: "Continue a chat turn that stopped on too_many_steps or model_cut_off (turn_id from chat.send or chat.turns): the model resumes from the turn's stored messages "
      + `with a fresh budget of model calls; no tool call it made runs again (its stored result is reused), and its writes keep the turn's id as their key. `
      + "It answers as chat.send does, under the same turn_id. An unknown turn_id is a 404. A turn that did not fail with one of those reasons, that stored no messages "
      + "(its message carried images, or it was stored before trajectories were kept), whose session has a later message of the owner's, or that is already continuing is a 409; "
      + "with no model configured it is a 503. A refusal calls no model and changes nothing.",
    permission: "owner", method: "POST", path: "/api/v1/chat/continue",
    input: object({ turn_id: string() }), output: TURN_OUTPUT,
    run: async (c, i) => {
      const llm = c.d.settings?.ask?.llm ?? null;
      if (llm === null) return refuse(503, NO_MODEL);
      const store = c.d.store;
      const stopped = await store.getChatTurn(i.turn_id);
      if (stopped === null) return refuse(404, "No chat turn has this id.");
      const [{ CONTINUABLE_REASONS }, { continueChatTurn, laterOwnerMessage }] = await Promise.all([import("../../interfaces/factory-store.js"), import("../../core/chat-agent.js")]);
      if (stopped.status !== "failed" || !(CONTINUABLE_REASONS as readonly (string | null)[]).includes(stopped.reason)) {
        return refuse(409, "Nothing was continued: only a turn that stopped on too_many_steps or model_cut_off continues.");
      }
      const trajectory = stopped.trajectory;
      if (trajectory === null) return refuse(409, "Nothing was continued: this turn kept no messages (its message carried images, it ran before they were kept, or its chat was removed).");
      const { session_id, turn_id } = stopped;
      const history = await store.listChatMessages(session_id);
      if (laterOwnerMessage(history, trajectory.messages[0]?.seq ?? 0)) return refuse(409, "Nothing was continued: the session has a later message of yours.");
      if (!(await store.resumeChatTurn(turn_id))) return refuse(409, "Nothing was continued: the turn is already continuing or has ended.");
      const turn = await turnRunner(c, llm, session_id, turn_id, async () => {}, (deps, o) => continueChatTurn(deps, session_id, turn_id, trajectory, o));
      return turn();
    },
  }),
  declare({
    id: "chat.transcript", area: "chat",
    description: "One chat session's stored messages in order (?session_id=<id>); an unknown session answers none. An assistant message whose turn showed item cards has them in items, rebuilt from the turn's stored item ids as chat.send builds them. A user message sent with images names them in images (id, name, media_type, size_bytes; the bytes through chat.image). "
      + "held, when a reply held writes: each as chat.send's held, with the seq of its reply and its state, how it was answered (confirmed or cancelled; absent while it waits).",
    permission: "owner", method: "GET", path: "/api/v1/chat/transcript",
    input: object({ session_id: string() }), output: object({ messages: array(jsonObject()), held: optional(array(object({ ...HELD, seq: integer(), state: optional(oneOf(["confirmed", "cancelled"] as const)) }))) }),
    run: async (c, i) => { const out = await (await import("../../core/chat-held.js")).transcriptOf(c.d.store, c.d.scanner, i.session_id); return { ...out, ...(out.held && { held: await (await keepGoing()).withKeepGoingCards(c.d.store, out.held) }), messages: await withItems(c, i.session_id, out.messages) }; },
  }),
  declare({
    id: "chat.image", area: "chat", description: "One image a chat message was sent with (?id=<id> from chat.transcript): its name, type and bytes as base64. An unknown id is a 404.",
    permission: "owner", method: "GET", path: "/api/v1/chat/image",
    input: object({ id: string() }), output: object({ id: string(), name: string(), media_type: string(), size_bytes: integer(), data: bytes() }),
    run: async (c, i) => {
      const image = await c.d.store.getChatImage(i.id);
      if (image === null) return refuse(404, "No chat image has this id.");
      const { created_by: _by, ...shown } = image;
      return shown;
    },
  }),
  declare({
    id: "chat.turns", area: "chat",
    description: `The recent chat turns, newest first, at most limit (default ${CHAT_TURNS_LIMIT}): each with its turn_id, session_id, status, reason and times, `
      + `its phase while it runs (writing, reading or adding_task; null when it is not running), `
      + `item_ids (the ids of the item cards the answered turn showed, null when none), `
      + `and its session's preview: the first question without its context line, cut to ${CHAT_PREVIEW_MAX} characters (null when it has none).`,
    permission: "owner", method: "GET", path: "/api/v1/chat/turns",
    input: object({ limit: optional(number()) }), output: object({ turns: array(jsonObject()) }),
    run: async (c, i) => ({
      turns: (await c.d.store.listChatTurns(i.limit ?? CHAT_TURNS_LIMIT)).map((t) => ({ ...t, preview: previewOf(t.preview) })),
    }),
  }),
  declare({
    id: "chat.decision", area: "chat",
    description: "The Needs-you decision of one item (?item=<id>), as the chat shows it: waiting (the owner is next), the item's title, its why (the question), "
      + "In short and the newest factory message (the evidence), its commands (one button each, with the viewer's allowed and reason) and its pending proposals "
      + "(each with its typed lines). advice is what the owner is advised to do (merge, close_plan, approve_plan, start_run, allow_files, retry, retry_tests or revise; null: the why says it), "
      + "main_action the command the one main button sends (null when no command the item takes now does what the advice says) and failure the error code the advice is about. "
      + "They are the item's own decision (items.get), so the item page and the chat say the same. stage is the item's stage and merge its merge readiness "
      + "(items.get's merge: enabled, or the reason it is not; reason \"not waiting for a merge\" means the build is not ready, null: no merge readiness); has_changes whether items.changes has a branch to show. An unknown item is a 404.",
    permission: "owner", method: "GET", path: "/api/v1/chat/decision",
    input: object({ item: string() }),
    output: object({
      waiting: boolean(), title: nullable(string()), why: jsonObject(), in_short: nullable(string()), evidence: nullable(string()),
      commands: array(jsonObject()), proposals: array(object({ id: string(), lines: array(string()) })),
      advice: nullable(string()), main_action: nullable(string()), failure: nullable(string()),
      stage: nullable(string()), merge: nullable(object({ enabled: boolean(), reason: nullable(string()) })), has_changes: boolean(),
    }),
    run: async (c, i) => {
      const detail = await itemDetail(c, i.item);
      if ("status" in detail) return detail;
      return decisionOf(detail);
    },
  }),
  declare({
    id: "chat.command", area: "chat",
    description: "Send one item command from the chat: a decision's button (command, with the reply box's words as note when it takes one), a reply as a sentence "
      + "(command sentence, its words as note: the controller reads it into pending proposals), or a proposal's Confirm all (proposal_confirm) or Cancel (proposal_cancel) "
      + "with the proposal's id. It is the item commands route's own request, with the same owner check: Approve and Merge answer their outcome and the item's state.",
    permission: "owner", method: "POST", path: "/api/v1/chat/command",
    input: object({ item: string(), command: string(), note: optional(string()), proposal: optional(string()) }),
    output: object({
      seq: integer(), command: string(), outcome: optional(string()), refusal: optional(nullable(string())), refusal_code: optional(nullable(string())), state: optional(jsonObject()),
    }),
    run: async (c, i) => {
      const { itemCommandSend } = await import("../../ui/commands.js");
      const { item, ...body } = i;
      const r = await itemCommandSend(c.d, item, Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)));
      const v = r.value as { error?: string; seq: number; command: string; outcome?: string; refusal?: string | null; refusal_code?: string | null; state?: Record<string, unknown> };
      if (r.status !== 202) return refuse(r.status, v.error ?? "The command was not sent.");
      return { seq: v.seq, command: v.command, ...(v.outcome !== undefined && { outcome: v.outcome }), ...("refusal" in v && { refusal: v.refusal ?? null, refusal_code: v.refusal_code ?? null }), ...(v.state && { state: v.state }) };
    },
  }),
  declare({
    id: "chat.held", area: "chat",
    description: "Answer a write the chat held for the owner's Confirm (id: chat.send's held id). confirm stores the held write's confirm as the owner's typed command, "
      + "as `factory confirm <id>` does: the controller runs it on its next poll (a desktop goal starts its run then). cancel marks it refused: nothing runs. "
      + "404 for an unknown id, 409 when it was already answered, 503 with no acting user.",
    permission: "owner", method: "POST", path: "/api/v1/chat/held",
    input: object({ id: string(), answer: oneOf(["confirm", "cancel"] as const) }), output: object({ state: oneOf(["confirmed", "cancelled"] as const) }),
    run: async (c, i) => {
      const actor = c.d.commands?.actor;
      if (actor === undefined || actor === null) return refuse(503, "No acting user: the answer was not stored.");
      const held = await c.d.store.getHeldWrite(i.id);
      if (held === null) return refuse(404, "This held write is not stored.");
      if (held.status !== "pending") return refuse(409, `This was already ${held.status === "refused" ? "cancelled or refused" : "confirmed"}.`);
      if (i.answer === "cancel") {
        return (await c.d.store.answerHeldWrite({ id: held.id, from: "pending", to: "refused" })) ? { state: "cancelled" as const } : refuse(409, "This was already answered.");
      }
      // The controller's confirm path (confirmHeldWrite) claims it pending → confirmed and runs it once; the key makes a second press store nothing.
      const { HELD_CONFIRM_COMMAND } = await import("../../shared/local-commands.js");
      await c.d.store.appendCliCommand({ key: `chat-held:${held.id}`, actor, command: HELD_CONFIRM_COMMAND, args: { held: held.id }, write_origin: "human_command" });
      return { state: "confirmed" as const };
    },
  }),
  declare({
    id: "chat.held-result", area: "chat",
    description: "How a held write stands after its Confirm: pending (not answered), confirmed (the factory took it, or takes it on its next pass) or refused "
      + "(cancelled, or the factory did not run it), with the factory's reason when it gave one (else null). A read: it answers nothing. 404 for an unknown id.",
    permission: "owner", method: "GET", path: "/api/v1/chat/held",
    input: object({ id: string() }), output: object({ state: oneOf(["pending", "confirmed", "refused"] as const), reason: nullable(string()) }),
    run: async (c, i) => {
      const held = await c.d.store.getHeldWrite(i.id);
      if (held === null) return refuse(404, "This held write is not stored.");
      const refusal = await c.d.store.commandRefusal(`chat-held:${held.id}`);
      // A guard refuses the confirm itself and leaves the write pending; a confirmed write ran, whatever a repeat of its confirm was told.
      const state = held.status === "pending" ? (refusal === null ? "pending" as const : "refused" as const) : held.status === "refused" ? "refused" as const : "confirmed" as const;
      // The controller's reply names the write and its id first; the page names the write itself. A guard's bare code is no reason to show.
      const why = state === "refused" ? / was not applied: ([\s\S]+)$/.exec(refusal ?? "")?.[1] : undefined;
      if (why === undefined) return { state, reason: null };
      const { Withholder } = await import("../../ui/withhold.js");
      return { state, reason: (await new Withholder(c.d.scanner).plain(why, { channel: "ui" })).text };
    },
  }),
  declare({
    id: "chat.mode", area: "chat",
    description: "The stored permission mode (permission_mode, one setting for the owner): ask_all, ask_irreversible (the default) or full. Read only: the chat shows it in its mode badge. "
      + "With it, what the chat works with: project (the configured repository's name) and model (the Ask model's name as configured); each absent when it is not known.",
    permission: "owner", method: "GET", path: "/api/v1/chat/mode",
    input: object({}), output: object({ mode: string(), project: optional(string()), model: optional(string()) }),
    run: async (c) => {
      const { effectiveGlobal } = await import("../../ui/settings-api.js");
      const [{ value }, model] = await Promise.all([effectiveGlobal(c.d, "permission_mode"), askModel(c)]);
      const project = c.d.settings?.repo?.name;
      return { mode: String(value), ...(project && { project }), ...(model && { model }) };
    },
  }),
  declare({ id: "chat.keep-going", area: "chat", description: "The Keep going window that runs now (its id and end, an ISO time), or null; the areas of the POST features that declare without_asking (what runs without asking in it); the chat's own tools the gate runs in it (chat_runs) and holds in it (chat_asks), read from the gate in mode full; the longest a start may ask for, in hours. A read.", permission: "owner", method: "GET", path: "/api/v1/chat/keep-going", input: object({}), output: object({ window: KEEP_GOING_WINDOW, without_asking: array(string()), chat_runs: array(string()), chat_asks: array(string()), max_hours: integer() }), run: async (c) => (await keepGoing()).readKeepGoing(c.d.store, c.d.clock.now(), (await import("../index.js")).registryOf(c.d).capabilities) }),
  declare({ id: "chat.keep-going.start", area: "chat", description: "Start the Keep going window: for hours (default 1, above 0 and at most 4) the chat's ordinary writes run without asking, then the stored mode applies again. While one runs it is extended: the same id, its end now plus the hours. More than 4 hours is a 400 and nothing is written. From the chat it is held for the owner's Start on its card in every mode: the model can ask for the card, never start the window.", permission: "owner", method: "POST", path: "/api/v1/chat/keep-going/start", input: object({ hours: optional(number()) }), output: object({ window: object({ id: string(), ends_at: string() }), extended: boolean() }), run: async (c, i) => answered(await (await keepGoing()).startAnswer(c.d.store, { hours: i.hours, actor: c.d.commands?.actor, now: c.d.clock.now() })) }),
  declare({ id: "chat.keep-going.end", area: "chat", description: "End now: the running Keep going window ends at once (its end set to now), so the stored mode applies again and the one report is posted on the factory's next pass. Not held, never run from a chat turn; ended false when none runs.", permission: "owner", method: "POST", path: "/api/v1/chat/keep-going/end", input: object({}), output: object({ ended: boolean() }), run: async (c) => answered(await (await keepGoing()).endAnswer(c.d.store, { actor: c.d.commands?.actor, now: c.d.clock.now() })) }),
  declare({
    id: "chat.starters", area: "chat",
    description: "What the empty chat offers to start from, at most 6 rows in this order: up to 2 that need the owner (system needs first: the missing model credential, an open alarm, a pause, as the overview counts them, "
      + "then items that need the owner as items.list ranks them), up to 2 new suggestions (newest first) and up to 2 other open items (the last changed first). "
      + "Each row gives its kind (item, suggestion or system), id (a system row: its action code), title and state (an item's item_phase, a system row's code, or new); an item row also gives reason_code (why it waits, or null). "
      + "A source with nothing to offer adds no row; only the store is read.",
    permission: "owner", method: "GET", path: "/api/v1/chat/starters",
    input: object({}), output: object({ starters: array(object({ kind: oneOf(["item", "suggestion", "system"] as const), id: string(), title: string(), state: string(), reason_code: optional(nullable(string())) })) }),
    run: async (c) => {
      const { answerOf, listItems } = await import("../../ui/api.js");
      const list = answerOf<{ items: readonly StarterItem[] }>(await listItems(c.d, new URLSearchParams()));
      if ("status" in list) return list;
      const open = list.items.filter((i) => i.title !== null && i.item_phase !== "system");
      const needs = open.filter((i) => i.blocked_on === "human");
      const recent = open.filter((i) => i.blocked_on !== "human").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const suggested = (await c.d.store.listSuggestions(SUGGESTIONS_READ)).filter((s) => s.state === "new");
      const item = (i: StarterItem) => ({ kind: "item" as const, id: i.id, title: i.title!, state: i.item_phase, reason_code: i.reason_code ?? null });
      const [{ systemActionsOf }, { Withholder }] = await Promise.all([import("../../ui/system-actions.js"), import("../../ui/withhold.js")]);
      const w = new Withholder(c.d.scanner);
      const acts = await systemActionsOf(c.d, c.d.clock.now(), c.d.factoryStatus ? await c.d.factoryStatus() : undefined, null);
      const system = await Promise.all(acts.map(async (a) => ({ kind: "system" as const, id: a.code, title: (await w.plain(a.text, {})).text, state: a.code })));
      return {
        starters: [
          ...[...system, ...needs.map(item)].slice(0, STARTERS_EACH),
          ...suggested.slice(0, STARTERS_EACH).map((s) => ({ kind: "suggestion" as const, id: s.id, title: s.title, state: s.state })),
          ...recent.slice(0, STARTERS_EACH).map(item),
        ],
      };
    },
  }),
];
