import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Pencil, RotateCw } from "lucide-react";
import { type ClipboardEvent, Fragment, type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { API, type Session, useApi } from "../api.js";
import { chatSendStream, chatTranscript, chatTurns, itemsList } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { CopyIcon, useCopy } from "../components/ui/copy.js";
import { Markdown } from "../components/ui/markdown.js";
import { Textarea } from "../components/ui/textarea.js";
import { TypingDots } from "../components/ui/typing-dots.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { withoutContext } from "../../../src/shared/chat-context.js";
import { AddModelCredential } from "./model-credential-dialog.js";
import { ReplyTable, reasonWords, replyParts } from "./chat-card.js";
import { ChatDecision, ModeBadge } from "./chat-decision.js";
import { AttachImages, ComposerTray, type SentImage, SentImages, pastedImages, useComposerImages, useImageDrop } from "./chat-images.js";

// The Chat page (design 09-dashboard-chat): one centred column, the conversation above and the composer pinned under
// it. It reads and writes through the generated typed client (web/src/api/generated.ts) only.

/**
 * One message: yours (its images, the error of its send, if it failed, and `replace` when it was sent by Edit or Regenerate to replace
 * the session's newest turn, so Try again replaces it too) or the chat's reply (with a note naming any image that was not sent).
 * A `partial` reply is the text that had streamed when a send broke or ended without an answer; that send's error row sits beneath it.
 */
type Said = { id: number; who: "you"; text: string; images?: SentImage[]; error?: string; needsCredential?: true; replace?: true } | { id: number; who: "chat"; text: string; note?: string; partial?: true };

interface Conversation {
  said: Said[];
  sessionId?: string;
  /** The unsent composer text, kept across a visit to another page. Pictures are not kept. */
  draft?: string;
  /** The send on its way: its AbortController (Stop), when it started (the elapsed line) and the reply text that has arrived. */
  pending?: { controller: AbortController; startedAt: number; text: string } | undefined;
  /** Edit: your message whose text is in the composer, and whether its Send replaces the server's newest turn. */
  editing?: { id: number; replace: boolean } | undefined;
}

const EMPTY: Conversation = { said: [] };
// Kept in the query cache, not in the page: going to another page and back keeps the conversation and its session, and a
// send that finishes while the page is away still lands. A reload starts empty; Continue your last chat refills it.
const KEY = ["chat", "conversation"] as const;
// The newest session, read once while the page is empty (design 09-dashboard-chat decision 1).
const LAST = ["chat", "last"] as const;

/** The stored user and assistant messages with words, as the page's messages: text only, no images, no context line. */
const restored = (messages: readonly Record<string, unknown>[]): Said[] =>
  messages.flatMap((m): Said[] => {
    if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return [];
    const text = m.role === "user" ? withoutContext(m.content) : m.content;
    return text === "" ? [] : [m.role === "user" ? { id: 0, who: "you", text } : { id: 0, who: "chat", text }];
  }).map((m, i) => ({ ...m, id: i + 1 }));

/** The conversation as Markdown: your messages after a bold You label, replies as their text, a blank line between. No images, no failed send, no pending answer. */
const conversationMarkdown = (said: readonly Said[]): string =>
  said
    .filter((m) => m.text !== "" && !(m.who === "you" && m.error !== undefined))
    .map((m) => (m.who === "you" ? `**${t("chat.you")}:** ${m.text}` : m.text))
    .join("\n\n");

/** Copy conversation: a ghost Button that copies the cached messages; "Copied" shows beside it for 1.5 s, as the Copy icon does. */
function CopyConversation({ said }: { said: readonly Said[] }) {
  const { done, copy } = useCopy(conversationMarkdown(said));
  return (
    <span className="inline-flex items-center gap-1">
      <Button type="button" variant="ghost" onClick={copy}>{t("chat.copyConversation")}</Button>
      <span aria-live="polite" className="text-xs text-text-2">{done ? t("copy.done") : ""}</span>
    </span>
  );
}

/** The example questions of the empty page; one click puts the question in the composer. */
const EXAMPLES: readonly MessageKey[] = ["chat.example.needs", "chat.example.working", "chat.example.failed", "chat.example.cost"];

/** The composer grows from one line up to this many, then scrolls. */
const MAX_LINES = 8;

/** Within this many pixels of the end, the column counts as read to the end and follows new messages. */
const NEAR_END = 80;

/** A reply as readable markdown: paragraphs, lists and code blocks in Markdown, a pipe table as a DataTable. */
function ChatReply({ text, note, regenerate }: { text: string; note?: string | undefined; regenerate?: { onClick: () => void; disabled: boolean } }) {
  const groups: ({ kind: "md"; text: string } | { kind: "table"; rows: string[][] })[] = [];
  for (const p of replyParts(text)) {
    if (p.kind === "table") {
      groups.push({ kind: "table", rows: p.rows });
      continue;
    }
    const md = p.kind === "code" ? `\`\`\`\n${p.text}\n\`\`\`` : p.text;
    const last = groups.at(-1);
    if (last?.kind === "md") last.text += `\n\n${md}`;
    else groups.push({ kind: "md", text: md });
  }
  return (
    <div className="min-w-0 space-y-3">
      {note !== undefined && <p data-raw className="text-sm text-text-2 wrap-anywhere">{note}</p>}
      {groups.map((g, i) => (g.kind === "md" ? <Markdown key={i} text={g.text} /> : <ReplyTable key={i} rows={g.rows} />))}
      <ButtonRow>
        <CopyIcon value={text} what={t("chat.copyReply")} />
        {regenerate && (
          <Button type="button" variant="ghost" size="icon" aria-label={t("chat.regenerate")} title={t("chat.regenerate")} disabled={regenerate.disabled} onClick={regenerate.onClick}>
            <RotateCw aria-hidden className="size-4" />
          </Button>
        )}
      </ButtonRow>
    </div>
  );
}

/** The names of the images a scan kept from the chat, as one plain sentence; undefined when none was. */
const withheldNote = (names: readonly string[] | undefined): string | undefined =>
  names?.length ? t("chat.imagesWithheld", { names: names.map((n) => `“${n}”`).join(", ") }) : undefined;

/** Seconds of waiting before the elapsed count shows. */
const ELAPSED_AFTER_S = 5;

/**
 * Beside Stop: "Answering…" until the first reply text arrives, then "Writing the answer…"; from 5 s on with "N s" after
 * it, counted once a second. Plain text, no live role.
 */
function Elapsed({ startedAt, writing }: { startedAt: number; writing: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const [before, after] = writing ? (["chat.phase.writing", "chat.phase.writingFor"] as const) : (["chat.sending", "chat.sendingFor"] as const);
  return <p className="text-sm text-text-2">{seconds < ELAPSED_AFTER_S ? t(before) : t(after, { seconds })}</p>;
}

/** The item a message is about (`/app/chat?item=<id>`), or null. */
const itemOf = (): string | null => new URLSearchParams(location.search).get("item");

/**
 * The Chat page (design 09-dashboard-chat): a greeting and example questions while empty; your messages as bubbles on
 * the right, replies (and a failed send's error with Try again) as plain text on the left; the composer stays at the bottom while the conversation scrolls.
 */
export function ChatPage() {
  const client = useQueryClient();
  const session = useApi<Session>(API.session, false);
  const token = session.data?.csrf_token;
  // Its query function hands back what is cached, so a refresh (r) keeps the conversation.
  const { data: chat = EMPTY } = useQuery({ queryKey: KEY, queryFn: () => client.getQueryData<Conversation>(KEY) ?? EMPTY, initialData: EMPTY, staleTime: Infinity, gcTime: Infinity });
  const update = (f: (c: Conversation) => Conversation) => client.setQueryData<Conversation>(KEY, (c) => f(c ?? EMPTY));
  // The newest session, read once when the page opens empty; none is read while the conversation holds messages.
  const last = useQuery({
    queryKey: LAST,
    queryFn: async () => (await chatTurns({ limit: 1 })).turns[0] ?? null,
    enabled: chat.said.length === 0,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const lastTurn = last.data;
  // A turn whose session has no question in words (no preview) has no messages to continue.
  const continuable = typeof lastTurn?.session_id === "string" && typeof lastTurn.preview === "string";
  const [continuing, setContinuing] = useState<"reading" | "failed" | null>(null);
  const continueLast = async () => {
    if (!continuable) return;
    setContinuing("reading");
    try {
      const said = restored((await chatTranscript({ session_id: String(lastTurn.session_id) })).messages);
      // Only while the page is still empty: a message typed and sent meanwhile keeps its place.
      update((c) => (c.said.length === 0 && said.length > 0 ? { ...c, said, sessionId: String(lastTurn.session_id) } : c));
      setContinuing(null);
    } catch {
      setContinuing("failed");
    }
  };
  const text = chat.draft ?? "";
  const setText = (draft: string) => update((c) => ({ ...c, draft }));
  // The query cache tells its observers a tick late, so the textarea is not given `value`: a controlled field that renders
  // a tick after the keystroke loses its caret. The field keeps what is typed; the cached draft is written beside it and
  // written back to the field only when it did not come from typing (a visit's return, an example, Send, New chat).
  const typed = useRef<string | null>(null);
  const putText = (draft: string) => {
    typed.current = null;
    setText(draft);
  };
  const field = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  // A reply landed while the column was scrolled up: "Jump to latest" shows until you reach the end again.
  const [missed, setMissed] = useState(false);
  const itemId = itemOf();
  const hint = useId();
  const composer = useComposerImages();
  const drop = useImageDrop(composer.add);

  // The app's content column scrolls (App.tsx `data-scroll-root`): follow new messages only while it is read to its end.
  useEffect(() => {
    const root = document.querySelector("[data-scroll-root]");
    if (!root) return;
    const onScroll = () => {
      follow.current = root.scrollHeight - root.scrollTop - root.clientHeight < NEAR_END;
      if (follow.current) setMissed(false);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => {
    const root = document.querySelector("[data-scroll-root]");
    // To the very end: the newest message then sits just above the composer, not under it.
    if (root && follow.current) root.scrollTop = root.scrollHeight;
    else if (root) setMissed(true);
  }, [chat.said.length, chat.pending]);

  const jumpToLatest = () => {
    const root = document.querySelector("[data-scroll-root]");
    if (root) root.scrollTop = root.scrollHeight;
    follow.current = true;
    setMissed(false);
  };

  // Runs on every render: a draft that came back to what the field showed before it was rendered still has to reach the field.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    if (typed.current === text) typed.current = null;
    else if (typed.current === null && el.value !== text) el.value = text;
  });

  // One line, growing with the text up to MAX_LINES, then it scrolls.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    const s = getComputedStyle(el);
    const line = Number.parseFloat(s.lineHeight) || 20;
    const max = line * MAX_LINES + Number.parseFloat(s.paddingTop || "0") + Number.parseFloat(s.paddingBottom || "0") + 2;
    el.style.height = `${Math.min(el.scrollHeight + 2, max)}px`;
    el.style.overflowY = el.scrollHeight + 2 > max ? "auto" : "hidden";
  }, [text]);

  /**
   * Sends `message` and its `images` (a new one, or the failed message `retry` again) and adds the reply or the error
   * under it. With `edit`, `retry` is your newest message: `message` replaces it, everything after it is dropped, and
   * chat.send replaces the server's newest turn when `edit.replace` is set (or a failed Edit's Try again).
   */
  const send = async (message: string, images: SentImage[], retry?: number, edit?: { replace: boolean }) => {
    const cached = client.getQueryData<Conversation>(KEY);
    if ((message === "" && images.length === 0) || token === undefined || cached?.pending) return;
    const at = retry === undefined ? -1 : (cached?.said ?? []).findIndex((m) => m.id === retry && m.who === "you");
    if (edit && at < 0) return;
    const before = cached?.said[at];
    const replace = edit?.replace ?? (before?.who === "you" && before.replace === true);
    const id = retry ?? Date.now();
    follow.current = true;
    client.removeQueries({ queryKey: LAST, exact: true });
    const controller = new AbortController();
    const { signal } = controller;
    // Stop ended this send: nothing of it lands any more, and a newer send owns the conversation.
    const settle = (f: (c: Conversation) => Conversation) => {
      if (!signal.aborted) update((c) => ({ ...f(c), pending: undefined }));
    };
    update((c) => ({
      ...c,
      // A new message or an Edit empties the draft in the same update; a retry leaves what is being typed.
      ...((retry === undefined || edit) && { draft: "", editing: undefined }),
      pending: { controller, startedAt: Date.now(), text: "" },
      said: retry === undefined
        ? [...c.said, { id, who: "you", text: message, ...(images.length > 0 && { images }) }]
        : edit
          ? [...c.said.slice(0, at), { id, who: "you", text: message, ...(replace && { replace: true }) }]
          : c.said.map((m) => (m.id === retry && m.who === "you" ? { id, who: "you", text: m.text, ...(m.images && { images: m.images }), ...(m.replace && { replace: true }) } : m)),
    }));
    const fail = (error: string, needsCredential = false) =>
      settle((c) => ({ ...c, said: c.said.map((m) => (m.id === id && m.who === "you" ? { ...m, error, ...(needsCredential && { needsCredential: true as const }) } : m)) }));
    // A broken or unfinished stream keeps the text that arrived as a reply; the error row then sits beneath it.
    const failKeeping = (error: string) => {
      const kept = client.getQueryData<Conversation>(KEY)?.pending?.text ?? "";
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
      const sessionId = client.getQueryData<Conversation>(KEY)?.sessionId;
      const res = await chatSendStream(
        token,
        {
          ...(sessionId === undefined ? {} : { session_id: sessionId }),
          text: message === "" ? message : `${context}${message}`,
          ...(images.length > 0 && { images: images.map(({ name, data }) => ({ name, data })) }),
          ...(replace && { replace_last_turn: true }),
        },
        // The text so far goes into the pending entry of the cache; after Stop or a settled send nothing more lands.
        (piece) => {
          if (!signal.aborted) update((c) => (c.pending?.controller === controller ? { ...c, pending: { ...c.pending, text: c.pending.text + piece } } : c));
        },
        signal,
      );
      if (signal.aborted) return;
      if (res.status === 503) fail(t("chat.off"));
      else if (!res.ok) failKeeping(t("chat.sendFailed", { reason: res.value.error ?? "" }).trim());
      else if (res.value.outcome !== "answered" || res.value.reply === undefined) {
        update((c) => ({ ...c, sessionId: res.value.session_id }));
        const note = withheldNote(res.value.images_withheld);
        if (res.value.reason === "setup_missing" && note === undefined) fail(reasonWords(res.value.reason), true);
        else fail(note ?? t("chat.noReply", { reason: reasonWords(res.value.reason, res.value.detail) }));
      } else {
        const reply = res.value.reply;
        const note = withheldNote(res.value.images_withheld);
        settle((c) => ({ ...c, sessionId: res.value.session_id, said: [...c.said, { id: id + 0.5, who: "chat", text: reply, ...(note !== undefined && { note }) }] }));
      }
    } catch {
      failKeeping(t("chat.failedRead"));
    }
  };

  /** Stop: abort the request and end the wait at once. The text that arrived stays as the reply, or the Stopped line when none did; the server's turn runs on and nothing later is shown. */
  const stop = () => {
    const pending = client.getQueryData<Conversation>(KEY)?.pending;
    if (!pending) return;
    pending.controller.abort();
    update((c) => ({ ...c, pending: undefined, said: [...c.said, { id: Date.now() + 0.25, who: "chat", text: pending.text === "" ? t("chat.stopped") : pending.text }] }));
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
   * A failed send reads as the chat's turn: where its answer would be, at the left. The text may hold one long
   * unbroken token (a request id, a path), so it breaks anywhere and Try again wraps under it when it runs out of room.
   */
  const errorRow = (m: Extract<Said, { who: "you" }>) => (
    <li data-from="chat" data-send-error className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <span className="sr-only">{t("chat.reply")}</span>
      <p role="alert" data-raw className="max-w-full min-w-0 text-sm text-pretty text-failed wrap-anywhere">{m.error}</p>
      {m.needsCredential ? (
        <AddModelCredential />
      ) : (
        <Button variant="secondary" size="sm" disabled={chat.pending !== undefined} onClick={() => void send(m.text, m.images ?? [], m.id)}>
          {t("chat.retry")}
        </Button>
      )}
    </li>
  );

  /** Send is on with text or at least one read image, once every image is read. */
  const canSend = (text.trim() !== "" || composer.ready > 0) && !composer.reading && chat.pending === undefined && token !== undefined;
  const submit = () => {
    if (!canSend) return;
    const message = text.trim();
    typed.current = null;
    const editing = chat.editing;
    void (editing === undefined ? send(message, composer.take()) : send(message, [], editing.id, editing));
  };

  /**
   * Edit: your newest message's text in the composer; Send then replaces it and its reply (send's retry branch). A
   * message the server stored (no error), or a failed Edit, replaces the server's newest turn; a failed new message does not.
   */
  const edit = (m: Extract<Said, { who: "you" }>) => {
    putText(m.text);
    update((c) => ({ ...c, editing: { id: m.id, replace: m.error === undefined || m.replace === true } }));
    field.current?.focus();
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedImages(e);
    if (files.length === 0) return;
    e.preventDefault();
    composer.add(files);
  };

  /** The message Edit applies to (the pencil and ArrowUp): your newest, with text and no images, while no answer is pending. */
  const editable = (m: Said, at: number): m is Extract<Said, { who: "you" }> =>
    m.who === "you" && at === chat.said.findLastIndex((x) => x.who === "you") && m.text !== "" && !m.images && chat.pending === undefined;

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // ArrowUp in an empty composer (no text, no images) edits your newest message, as the pencil does.
    if (e.key === "ArrowUp" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && text === "" && composer.images.length === 0) {
      const at = chat.said.findLastIndex((m) => m.who === "you");
      const m = chat.said[at];
      if (m !== undefined && editable(m, at)) {
        e.preventDefault();
        edit(m);
      }
      return;
    }
    // Enter sends; Shift+Enter is a new line. An IME's Enter (composing Korean or Japanese) only ends the composition.
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    submit();
  };

  /**
   * New chat: no messages, no typed text or images, no session: the next send starts a session of its own. A send still
   * on its way is stopped, so its reply does not land in the new chat.
   */
  const reset = () => {
    client.getQueryData<Conversation>(KEY)?.pending?.controller.abort();
    typed.current = null;
    update(() => EMPTY);
    for (const i of composer.images) composer.remove(i.key);
  };

  /** Regenerate: drops the newest reply and sends your message before it again, in its own bubble (send's retry branch), replacing the server's newest turn. */
  const regenerate = (reply: number) => {
    const mine = mineBefore(reply);
    if (mine === undefined) return;
    // The message is marked `replace`, so send's request replaces the server's newest turn and a failed Try again does too.
    update((c) => ({ ...c, said: c.said.filter((m) => m.id !== chat.said[reply]?.id).map((m) => (m.id === mine.id && m.who === "you" ? { ...m, replace: true as const } : m)) }));
    void send(mine.text, mine.images ?? [], mine.id);
  };

  const empty = chat.said.length === 0;
  return (
    <div data-page-fill className="mx-auto flex w-full max-w-[48rem] min-w-0 flex-1 flex-col">
      {/* No visible title (owner, 2026-11-28): the sidebar already says Chat. The h1 stays for screen readers. */}
      <h1 className="sr-only">{t("page.chat")}</h1>
      {/* The page's own action row at the top right, in the place of a header's actions, with no title beside it. */}
      {/* The mode Badge sits at the start of the row, above the conversation (decision 2); New chat stays at the end. */}
      <div data-chat-actions className="flex min-w-0 flex-wrap items-center justify-between gap-2 pb-3">
        <ModeBadge />
        <div className="flex items-center gap-2">
          {!empty && <CopyConversation said={chat.said} />}
          <Button variant="secondary" onClick={reset}>{t("chat.newChat")}</Button>
        </div>
      </div>
      {/* Opened on an item (?item=): its Needs-you decision, first in the conversation (decisions 3 and 4). */}
      {itemId === null ? null : <ChatDecision item={itemId} token={token} />}
      {empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-6 py-10 text-center">
          <div className="space-y-2">
            <p className="text-lg font-semibold text-balance">{t("chat.greeting")}</p>
            <p className="mx-auto max-w-md text-sm text-pretty text-text-2">{t("chat.greetingBody")}</p>
          </div>
          {continuable && (
            <div className="space-y-2">
              <Button type="button" variant="ghost" disabled={continuing === "reading"} onClick={() => void continueLast()}>
                {t("chat.continue")}
              </Button>
              {continuing === "failed" && <p role="alert" className="text-sm text-failed">{t("chat.continueFailed")}</p>}
            </div>
          )}
          <ul aria-label={t("chat.examples")} className="flex max-w-xl flex-wrap justify-center gap-2">
            {EXAMPLES.map((key) => (
              <li key={key}>
                <Button
                  className="rounded-pill!"
                  onClick={() => {
                    putText(t(key));
                    field.current?.focus();
                  }}
                >
                  {t(key)}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ol aria-label={t("chat.conversation")} className="flex min-w-0 flex-1 flex-col gap-8 pb-8">
          {chat.said.map((m, at) =>
            m.who === "you" ? (
              <Fragment key={m.id}>
                <li data-from="you" className="flex min-w-0 flex-col items-end">
                  <span className="sr-only">{t("chat.you")}</span>
                  {m.images && <SentImages images={m.images} />}
                  {m.text !== "" && (
                  <p data-raw className="max-w-[85%] min-w-0 rounded-card bg-surface-2 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
                    {m.text}
                  </p>
                  )}
                  {m.text !== "" && (
                    <ButtonRow>
                      {editable(m, at) && (
                        <Button type="button" variant="ghost" size="icon" aria-label={t("chat.edit")} title={t("chat.edit")} onClick={() => edit(m)}>
                          <Pencil aria-hidden className="size-4" />
                        </Button>
                      )}
                      <CopyIcon value={m.text} what={t("chat.copyYours")} />
                    </ButtonRow>
                  )}
                </li>
                {m.error !== undefined && !(chat.said[at + 1] as { partial?: true } | undefined)?.partial && errorRow(m)}
              </Fragment>
            ) : (
              <Fragment key={m.id}>
                <li data-from="chat" className="min-w-0">
                  <span className="sr-only">{t("chat.reply")}</span>
                  <ChatReply
                    text={m.text}
                    note={m.note}
                    {...(at === chat.said.length - 1 && !m.partial && mineBefore(at) !== undefined && { regenerate: { onClick: () => regenerate(at), disabled: chat.pending !== undefined } })}
                  />
                </li>
                {m.partial && !(chat.said[at + 1] as { partial?: true } | undefined)?.partial && keptSend(at) !== undefined && errorRow(keptSend(at)!)}
              </Fragment>
            ),
          )}
          {chat.pending && (
            <li data-from="chat" className="min-w-0">
              {chat.pending.text === "" ? <TypingDots label={t("chat.answering")} /> : <ChatReply text={chat.pending.text} />}
            </li>
          )}
        </ol>
      )}
      {/*
        Pinned to the bottom of the scrolling column; the page's colour behind it, faded in above it, hides the messages
        scrolling under. The safe-area inset keeps it above a phone's home indicator.
      */}
      <form
        className="sticky bottom-0 bg-bg pt-2 pb-[env(safe-area-inset-bottom)] before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-linear-to-t before:from-bg"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        {...drop.handlers}
      >
        {/* Out of the flow, just above the composer: it moves neither the composer nor the conversation. */}
        {missed && (
          <Button type="button" variant="ghost" size="icon" aria-label={t("chat.jumpLatest")} title={t("chat.jumpLatest")} className="absolute bottom-full left-1/2 z-10 -translate-x-1/2 -translate-y-2 rounded-pill! bg-surface-2!" onClick={jumpToLatest}>
            <ArrowDown aria-hidden className="size-4" />
          </Button>
        )}
        <ComposerTray images={composer.images} remove={composer.remove} />
        <div data-dropping={drop.dragging || undefined} className={cn("relative rounded-card", drop.dragging && "ring-2 ring-focus")}>
          <AttachImages add={composer.add} disabled={chat.pending !== undefined} className="absolute bottom-1.5 left-2 rounded-pill!" />
          <Textarea
            ref={field}
            aria-label={t("chat.field")}
            aria-describedby={hint}
            placeholder={t("chat.placeholder")}
            rows={1}
            className="block w-full resize-none rounded-card! py-3 pr-14 pl-12 leading-5 shadow-sm"
            defaultValue={text}
            onChange={(e) => {
              typed.current = e.target.value;
              setText(e.target.value);
              // An emptied composer ends an Edit: the next Send is a new message.
              if (e.target.value === "" && chat.editing !== undefined) update((c) => ({ ...c, editing: undefined }));
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          {chat.pending === undefined && (
            <Button
              type="submit"
              variant="primary"
              size="icon"
              aria-label={t("chat.send")}
              disabled={!canSend}
              className="absolute right-2 bottom-1.5 rounded-pill!"
            >
              <ArrowUp aria-hidden className="size-4" />
            </Button>
          )}
        </div>
        {chat.pending !== undefined && (
          <div className="flex items-center justify-end gap-3 pt-2">
            <Elapsed startedAt={chat.pending.startedAt} writing={chat.pending.text !== ""} />
            <Button type="button" variant="secondary" size="md" onClick={stop}>
              {t("chat.stop")}
            </Button>
          </div>
        )}
        <p id={hint} className="py-2 text-center text-xs text-text-3">{t("chat.hint")}</p>
      </form>
    </div>
  );
}
