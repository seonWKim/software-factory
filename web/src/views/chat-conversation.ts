import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { type ChatContinueOutput, type ChatTranscriptOutput, type ChatsRecentOutput, chatContinue, chatSendStream, chatTranscript, chatsRecent, chatsRemove, itemsList } from "../api/generated.js";
import type { AgentStepRow } from "../components/ui/agent-steps.js";
import { t } from "../i18n/index.js";
import { useUrlParam } from "../lib/url-param.js";
import { BASE } from "../pages.js";
import { withoutContext } from "../../../src/shared/chat-context.js";
import { reasonWords } from "./chat-card.js";
import { type SentImage } from "./chat-images.js";
import type { HeldWrite } from "./chat-held.js";
import { type ReplyFacts, withheldNote } from "./chat-parts.js";
import type { ReplyItems, SendResult } from "./chat-decision.js";
import type { SuggestionRow } from "./suggestions-row.js";

/**
 * One message: yours (its images, the error of its send, if it failed, and `replace` when it was sent by Edit or Regenerate to replace
 * the session's newest turn, so Try again replaces it too) or the chat's reply (with a note naming any image that was not sent).
 * A failed send that stopped on too_many_steps or model_cut_off, with no images, keeps its `turn`: the turn_id Continue resumes (chat.continue).
 * A `partial` reply is the text that had streamed when a send broke or ended without an answer; that send's error row sits beneath it.
 * A reply's `suggestions` are the rows its turn's suggestions.list read returned (chat.send's suggestions), drawn under it as a card.
 * A reply's `facts` are what its turn cost and how long it took (chat.send's cost_usd and duration_ms), kept for this page session only.
 * A reply's `items` are the item cards the server built for it (chat.send's items); `sent` holds, per item id, what the command you sent from its card did.
 * A reply's `held` are the writes its turn held for your Confirm (chat.send's held), each with how you answered it once you did.
 */
export type Said =
  | { id: number; who: "you"; text: string; images?: SentImage[]; error?: string; needsCredential?: true; replace?: true; turn?: string }
  | { id: number; who: "chat"; text: string; note?: string; partial?: true; stopped?: true; steps?: AgentStepRow[]; suggestions?: SuggestionRow[]; items?: ReplyItems; sent?: Readonly<Record<string, SendResult>>; held?: HeldWrite[]; facts?: ReplyFacts };

export type YourMessage = Extract<Said, { who: "you" }>;

export interface Conversation {
  /** Names the conversation in this tab, before it has a session too: what a send still on its way answers into. */
  key?: number;
  said: Said[];
  sessionId?: string;
  /** Opened from the list or the address: its stored messages are being read, or could not be. */
  reading?: "reading" | "failed" | undefined;
  /** When you last sent in it from this tab; the list shows it by this time until the server lists it. */
  sentAt?: number;
  /** The unsent composer text, kept across a visit to another page. Pictures are not kept. */
  draft?: string;
  /** The send on its way: its AbortController (Stop), when it started (the elapsed line) and the reply text that has arrived. */
  pending?: { controller: AbortController; startedAt: number; text: string; steps: AgentStepRow[] } | undefined;
  /** Edit: your message whose text is in the composer, and whether its Send replaces the server's newest turn. */
  editing?: { id: number; replace: boolean } | undefined;
}

const EMPTY: Conversation = { said: [] };
// Kept in the query cache, not in the page: going to another page and back keeps the conversations, and a send that
// finishes while the page, or its conversation, is away still lands in its own conversation. KEY is the open one, KEPT
// the others with messages that this tab had open. After a reload the address (`session`) opens the same chat again.
const KEY = ["chat", "conversation"] as const;
const KEPT = ["chat", "kept"] as const;
/** The list of recent chats (chats.recent, chat-recent.tsx), read again after each send. */
export const RECENT = ["chat", "recent"] as const;

let keys = 0;
const opened = (c: QueryClient): Conversation => c.getQueryData<Conversation>(KEY) ?? EMPTY;
const keptOf = (c: QueryClient): Conversation[] => c.getQueryData<Conversation[]>(KEPT) ?? [];
const byKey = (c: QueryClient, key: number | undefined) => [opened(c), ...keptOf(c)].find((x) => x.key === key);
/** Changes the conversation named `key`, whether it is the open one or not. */
function change(c: QueryClient, key: number | undefined, f: (x: Conversation) => Conversation): void {
  if (opened(c).key === key) c.setQueryData<Conversation>(KEY, f(opened(c)));
  else c.setQueryData<Conversation[]>(KEPT, keptOf(c).map((x) => (x.key === key ? f(x) : x)));
}

// The newest chat of the list (a check's hidden chat is never offered), read once while the page is empty (design 09-dashboard-chat decision 1).
const LAST = ["chat", "last"] as const;

/** The chat's reply entry for an answered turn (chat.send or chat.continue), under your message `id`. */
/** The steps with `step` in its place by id, or last when new. */
const withStep = (steps: AgentStepRow[], step: AgentStepRow): AgentStepRow[] =>
  steps.some((s) => s.id === step.id) ? steps.map((s) => (s.id === step.id ? step : s)) : [...steps, step];

const replyEntry = (id: number, v: ChatContinueOutput): Said => {
  const note = withheldNote(v.images_withheld);
  return { id: id + 0.5, who: "chat", text: v.reply ?? "", ...(note !== undefined && { note }), ...(v.steps?.length && { steps: v.steps }), ...(v.suggestions?.length && { suggestions: v.suggestions }), ...(v.items && { items: v.items }), ...(v.held?.length && { held: v.held }), facts: { cost_usd: v.cost_usd, duration_ms: v.duration_ms } };
};

/** The stored user and assistant messages with words, as the page's messages: text only, no images, no context line, and under a reply the writes it held and the item cards the server rebuilt from its stored ids. */
const restored = ({ messages, held = [] }: ChatTranscriptOutput): Said[] =>
  messages.flatMap((m): Said[] => {
    const cards = held.filter((h) => h.seq === m.seq);
    if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return [];
    const text = m.role === "user" ? withoutContext(m.content) : m.content;
    return text === "" ? [] : [m.role === "user" ? { id: 0, who: "you", text } : { id: 0, who: "chat", text, ...(cards.length > 0 && { held: cards }), ...(m.items !== undefined && { items: m.items as ReplyItems }) }];
  }).map((m, i) => ({ ...m, id: i + 1 }));

/**
 * The Chat page's conversations: the cached messages and the send, stop, edit, regenerate, open and New chat logic on them.
 * `onSend` runs when a send starts and `onSwitch` when another conversation opens, with whether what is in the composer
 * stays in it; the page keeps the rest of its own state.
 */
export function useChatConversation({ token, itemId, memory = true, onSend, onSwitch }: { token: string | undefined; itemId: string | null; /** The composer's memory chip: false sends no memory block (chat.send memory). */ memory?: boolean; onSend: () => void; onSwitch: (keepComposer: boolean) => void }) {
  const client = useQueryClient();
  // Its query function hands back what is cached, so a refresh (r) keeps the conversation.
  const { data: chat = EMPTY } = useQuery({ queryKey: KEY, queryFn: () => opened(client), initialData: EMPTY, staleTime: Infinity, gcTime: Infinity });
  const { data: kept = [] } = useQuery({ queryKey: KEPT, queryFn: () => keptOf(client), initialData: [], staleTime: Infinity, gcTime: Infinity });
  const update = (f: (c: Conversation) => Conversation) => change(client, opened(client).key, f);
  // The newest chat of the list (a check's hidden chat is never offered), read once when the page opens empty; none is read while the conversation holds messages.
  const last = useQuery({
    queryKey: LAST,
    queryFn: async () => (await chatsRecent({ limit: 1 })).chats[0] ?? null,
    enabled: chat.said.length === 0 && chat.reading === undefined,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const lastTurn = last.data;
  // A turn whose session has no question in words (no preview) has no messages to continue.
  const continuable = typeof lastTurn?.session_id === "string" && typeof lastTurn.preview === "string";

  /** Makes `next` the open conversation. The one it replaces is kept when it has messages, its send still on its way. */
  const show = (next: Conversation, keepComposer: boolean) => {
    const from = opened(client);
    client.setQueryData<Conversation[]>(KEPT, [...keptOf(client).filter((c) => c.key !== next.key), ...(from.said.length > 0 ? [{ ...from, key: from.key ?? ++keys }] : [])]);
    client.setQueryData<Conversation>(KEY, next);
    onSwitch(keepComposer);
  };

  /** Text typed in a chat with no messages comes along to the one opened, so picking a chat never loses it; a chat with messages keeps its own. */
  const withTyped = (c: Conversation): [Conversation, boolean] => {
    const from = opened(client);
    const blank = from.said.length === 0;
    return [{ ...c, draft: [c.draft, blank && from.draft].filter(Boolean).join("\n") }, blank];
  };

  /** Opens the chat this tab still has under `key`: one whose first answer is on its way has no session yet. */
  const openKept = (key: number) => {
    const here = keptOf(client).find((c) => c.key === key);
    if (here) show(...withTyped(here));
  };

  /** Opens a stored chat: the one this tab has, else its stored messages; the next send continues its session. */
  const openChat = async (sessionId: string) => {
    const from = opened(client);
    if (from.sessionId === sessionId && from.reading !== "failed") return;
    const here = keptOf(client).find((c) => c.sessionId === sessionId);
    if (here) return openKept(here.key!);
    const key = ++keys;
    show(...withTyped({ key, sessionId, said: [], reading: "reading" }));
    try {
      const said = restored(await chatTranscript({ session_id: sessionId }));
      // A session with nothing stored (its one turn failed) has nothing to show or continue: the start screen.
      change(client, key, ({ reading: _, sessionId: _none, ...c }) => (said.length === 0 ? c : { ...c, said, sessionId }));
    } catch {
      change(client, key, (c) => ({ ...c, reading: "failed" }));
    }
  };
  const continueLast = async () => {
    if (continuable) await openChat(String(lastTurn.session_id));
  };

  // The address holds the open chat's session (`?session=`), so a reload, a copied link or a new tab opens it.
  const [, setParam] = useUrlParam("session");
  const inAddress = () => new URLSearchParams(location.search).get("session");
  useEffect(() => {
    const id = inAddress();
    if (id) void openChat(id);
  }, []);
  // On every render: a link inside the page (`?item=`) drops it without changing the chat.
  useEffect(() => {
    const id = opened(client).sessionId ?? null;
    if (location.pathname === `${BASE}chat` && inAddress() !== id) setParam(id);
  });

  /**
   * Sends `message` and its `images` (a new one, or the failed message `retry` again) and adds the reply or the error
   * under it. With `edit`, `retry` is your newest message: `message` replaces it, everything after it is dropped, and
   * chat.send replaces the server's newest turn when `edit.replace` is set (or a failed Edit's Try again).
   */
  const send = async (message: string, images: SentImage[], retry?: number, edit?: { replace: boolean }) => {
    const cached = opened(client);
    if ((message === "" && images.length === 0) || token === undefined || cached.pending || cached.reading) return;
    const at = retry === undefined ? -1 : cached.said.findIndex((m) => m.id === retry && m.who === "you");
    if (edit && at < 0) return;
    const before = cached.said[at];
    const replace = edit?.replace ?? (before?.who === "you" && before.replace === true);
    const id = retry ?? Date.now();
    const key = cached.key ?? ++keys;
    onSend();
    client.removeQueries({ queryKey: LAST, exact: true });
    const controller = new AbortController();
    const { signal } = controller;
    // Every later change goes to this conversation by its key: another one may be open by then.
    const mine = (f: (c: Conversation) => Conversation) => change(client, key, f);
    // Stop ended this send: nothing of it lands any more, and a newer send owns the conversation.
    const settle = (f: (c: Conversation) => Conversation) => {
      if (signal.aborted) return;
      mine((c) => ({ ...f(c), pending: undefined }));
      void client.invalidateQueries({ queryKey: RECENT });
    };
    update((c) => ({
      ...c,
      key,
      sentAt: Date.now(),
      // A new message or an Edit empties the draft in the same update; a retry leaves what is being typed.
      ...((retry === undefined || edit) && { draft: "", editing: undefined }),
      pending: { controller, startedAt: Date.now(), text: "", steps: [] },
      said: retry === undefined
        ? [...c.said, { id, who: "you", text: message, ...(images.length > 0 && { images }) }]
        : edit
          ? [...c.said.slice(0, at), { id, who: "you", text: message, ...(replace && { replace: true }) }]
          : c.said.map((m) => (m.id === retry && m.who === "you" ? { id, who: "you", text: m.text, ...(m.images && { images: m.images }), ...(m.replace && { replace: true }) } : m)),
    }));
    const fail = (error: string, needsCredential = false, turn?: string) =>
      settle((c) => ({ ...c, said: c.said.map((m) => (m.id === id && m.who === "you" ? { ...m, error, ...(needsCredential && { needsCredential: true as const }), ...(turn !== undefined && { turn }) } : m)) }));
    // A broken or unfinished stream keeps the text that arrived as a reply; the error row then sits beneath it.
    const failKeeping = (error: string) => {
      const kept = byKey(client, key)?.pending?.text ?? "";
      if (kept === "" || signal.aborted) return fail(error);
      settle((c) => ({
        ...c,
        said: [...c.said.map((m) => (m.id === id && m.who === "you" ? { ...m, error } : m)), { id: Date.now() + 0.75, who: "chat", text: kept, partial: true }],
      }));
    };
    try {
      // The item's title, state and stage come from the stored items list, so the chat can answer "What is this?".
      const list = itemId === null ? null : await client.fetchQuery({ queryKey: ["chat", "items"], queryFn: () => itemsList({}), staleTime: 10_000 });
      const item = list?.items.find((i) => i.id === itemId);
      const context = item === undefined ? "" : `${t("chat.contextItem", { title: item.title ?? t("chat.untitled"), state: item.state_label, stage: item.stage })}\n\n`;
      if (signal.aborted) return;
      const sessionId = byKey(client, key)?.sessionId;
      const res = await chatSendStream(
        token,
        {
          ...(sessionId === undefined ? {} : { session_id: sessionId }),
          text: message === "" ? message : `${context}${message}`,
          ...(images.length > 0 && { images: images.map(({ name, data }) => ({ name, data })) }),
          ...(replace && { replace_last_turn: true }),
          ...(!memory && { memory: false }),
        },
        // The text so far goes into the pending entry of the cache; after Stop or a settled send nothing more lands.
        (piece) => {
          if (!signal.aborted) mine((c) => (c.pending?.controller === controller ? { ...c, pending: { ...c.pending, text: c.pending.text + piece } } : c));
        },
        // A step event: a new step joins the pending entry, a known one (same id) is replaced by its new state.
        (step) => {
          if (!signal.aborted) mine((c) => (c.pending?.controller === controller ? { ...c, pending: { ...c.pending, steps: withStep(c.pending.steps, step) } } : c));
        },
        signal,
      );
      if (signal.aborted) return;
      if (res.status === 503) fail(t("chat.off"));
      else if (!res.ok) failKeeping(t("chat.sendFailed", { reason: res.value.error ?? "" }).trim());
      else if (res.value.outcome !== "answered" || res.value.reply === undefined) {
        mine((c) => ({ ...c, sessionId: res.value.session_id }));
        const note = withheldNote(res.value.images_withheld);
        if (res.value.reason === "setup_missing" && note === undefined) fail(reasonWords(res.value.reason), true);
        else if (res.value.reason === "restarted") fail(reasonWords(res.value.reason));
        else {
          const resumable = (res.value.reason === "too_many_steps" || res.value.reason === "model_cut_off") && images.length === 0;
          fail(note ?? t("chat.noReply", { reason: reasonWords(res.value.reason, res.value.detail) }), false, resumable ? res.value.turn_id : undefined);
        }
      } else {
        const entry = replyEntry(id, res.value);
        settle((c) => ({ ...c, sessionId: res.value.session_id, said: [...c.said, entry] }));
      }
    } catch {
      failKeeping(t("chat.failedRead"));
    }
  };

  /** Continue: resumes the stopped turn `turn` of your message `message` (chat.continue) and answers under it like a send. */
  const continueTurn = async (message: number, turn: string) => {
    if (token === undefined || opened(client).pending) return;
    const { key } = opened(client);
    const controller = new AbortController();
    const { signal } = controller;
    const settle = (f: (c: Conversation) => Conversation) => {
      if (signal.aborted) return;
      change(client, key, (c) => ({ ...f(c), pending: undefined }));
      void client.invalidateQueries({ queryKey: RECENT });
    };
    const mark = (c: Conversation, change: (m: YourMessage) => YourMessage) => c.said.map((m) => (m.id === message && m.who === "you" ? change(m) : m));
    update((c) => ({ ...c, pending: { controller, startedAt: Date.now(), text: "", steps: [] } }));
    try {
      const res = await chatContinue(token, { turn_id: turn }, signal);
      if (signal.aborted) return;
      if (res.status === 503) settle((c) => ({ ...c, said: mark(c, (m) => ({ ...m, error: t("chat.off") })) }));
      else if (!res.ok) settle((c) => ({ ...c, said: mark(c, (m) => ({ ...m, error: t("chat.sendFailed", { reason: res.value.error ?? "" }).trim() })) }));
      else if (res.value.outcome !== "answered" || res.value.reply === undefined) {
        const error = t("chat.noReply", { reason: reasonWords(res.value.reason, res.value.detail) });
        settle((c) => ({ ...c, said: mark(c, (m) => ({ ...m, error })) }));
      } else {
        const entry = replyEntry(message, res.value);
        settle((c) => ({
          ...c,
          said: [...mark(c, ({ error: _e, turn: _t, ...m }) => m), entry],
        }));
      }
    } catch {
      settle((c) => ({ ...c, said: mark(c, (m) => ({ ...m, error: t("chat.failedRead") })) }));
    }
  };

  /** Stop: abort the request and end the wait at once. The text that arrived stays as the reply, marked `stopped` so the page shows a note under it, or the Stopped line when none did; the server's turn runs on and nothing later is shown. */
  const stop = () => {
    const { pending } = opened(client);
    if (!pending) return;
    pending.controller.abort();
    // The steps that finished stay under the stopped reply; one still running did not finish.
    const steps = pending.steps.filter((s) => s.state !== "running");
    const kept = steps.length > 0 ? { steps } : {};
    const entry: Said = pending.text === "" ? { id: Date.now() + 0.25, who: "chat", text: t("chat.stopped"), ...kept } : { id: Date.now() + 0.25, who: "chat", text: pending.text, stopped: true, ...kept };
    update((c) => ({ ...c, pending: undefined, said: [...c.said, entry] }));
  };

  /** Your message whose turn the entry at `at` belongs to: the one before it, past any kept replies of its failed sends. */
  const mineBefore = (at: number) => {
    let k = at - 1;
    while (chat.said[k]?.who === "chat" && (chat.said[k] as { partial?: true }).partial) k--;
    const m = chat.said[k];
    return m?.who === "you" ? m : undefined;
  };

  /** The failed send of your message that a run of kept replies ending at `at` belongs to. */
  const keptSend = (at: number) => {
    const m = mineBefore(at + 1);
    return m?.error !== undefined ? m : undefined;
  };

  /**
   * Edit: marks your newest message as the one being edited; Send then replaces it and its reply (send's retry branch). A
   * message the server stored (no error), or a failed Edit, replaces the server's newest turn; a failed new message does not.
   */
  const startEdit = (m: YourMessage) => update((c) => ({ ...c, editing: { id: m.id, replace: m.error === undefined || m.replace === true } }));

  /**
   * New chat: no messages, no typed text, no session: the next send starts a session of its own. A chat left with
   * messages is kept, its send still on its way, and answers where it was asked.
   */
  const newChat = () => show({ key: ++keys, said: [] }, false);

  /**
   * Removes a chat for good: on the server, then from all this tab keeps of it. The open one gives way to a new chat.
   * One with no session (its first send never reached an answer) is only in this tab. Answers why not, or null.
   */
  const removeChat = async ({ session, key }: { session?: string | undefined; key?: number | undefined }): Promise<string | null> => {
    if (session !== undefined) {
      if (token === undefined) return t("chats.removeFailed");
      const res = await chatsRemove(token, { session_id: session }).catch(() => null);
      // A 404: nothing is stored under it any more, so it only has to go here.
      if (res === null || (!res.ok && res.status !== 404)) return res?.value.error ?? t("chats.removeFailed");
    }
    const gone = (c: Conversation) => (session === undefined ? c.key === key : c.sessionId === session);
    if (gone(opened(client))) newChat();
    client.setQueryData<Conversation[]>(KEPT, keptOf(client).filter((c) => !gone(c)));
    if (session === undefined) return null;
    // A read on its way may still hold the chat: it is dropped, and the list read again.
    await client.cancelQueries({ queryKey: RECENT });
    client.setQueriesData<ChatsRecentOutput>({ queryKey: RECENT }, (r) => {
      const chats = r?.chats.filter((c) => c.session_id !== session) ?? [];
      return r && { total: r.total - (r.chats.length - chats.length), chats };
    });
    void client.invalidateQueries({ queryKey: RECENT });
    void client.resetQueries({ queryKey: LAST });
    client.removeQueries({ queryKey: ["chat", "transcript", session] });
    return null;
  };

  /** Regenerate: drops the newest reply and sends your message before it again, in its own bubble (send's retry branch), replacing the server's newest turn. */
  const regenerate = (reply: number) => {
    const mine = mineBefore(reply);
    if (mine === undefined) return;
    // The message is marked `replace`, so send's request replaces the server's newest turn and a failed Try again does too.
    update((c) => ({ ...c, said: c.said.filter((m) => m.id !== chat.said[reply]?.id).map((m) => (m.id === mine.id && m.who === "you" ? { ...m, replace: true as const } : m)) }));
    void send(mine.text, mine.images ?? [], mine.id);
  };

  /** Your answer to held write `id` under reply `reply`, kept on the reply so its buttons stay answered. */
  const answerHeld = (reply: number, id: string, state: NonNullable<HeldWrite["state"]>) =>
    change(client, chat.key, (c) => ({ ...c, said: c.said.map((m) => (m.id === reply && m.who === "chat" && m.held ? { ...m, held: m.held.map((h) => (h.id === id ? { ...h, state } : h)) } : m)) }));

  /** What the command you sent for item `item` from a card under reply `reply` did, kept on the reply so its card stays answered. */
  const answerItem = (reply: number, item: string, result: SendResult) =>
    change(client, chat.key, (c) => ({ ...c, said: c.said.map((m) => (m.id === reply && m.who === "chat" ? { ...m, sent: { ...m.sent, [item]: result } } : m)) }));

  return { chat, kept, update, continuable, continueLast, openChat, openKept, newChat, removeChat, send, continueTurn, stop, mineBefore, keptSend, startEdit, regenerate, answerHeld, answerItem };
}
