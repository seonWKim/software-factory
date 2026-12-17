import { ArrowDown, ArrowUp, History, Pencil, SquarePen } from "lucide-react";
import { type ClipboardEvent, Fragment, type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { withoutContext } from "../../../src/shared/chat-context.js";
import { API, type Session, useApi } from "../api.js";
import { HttpError } from "../api/client.js";
import { pluginsSkillsText } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { CopyIcon } from "../components/ui/copy.js";
import { ModalPanel } from "../components/ui/dialog.js";
import { BUBBLE, COMPOSER_INNER, COMPOSER_PANEL, ErrorNote, FLOAT_FILL, LG_PX, Loading, useWide } from "../components/ui/parts.js";
import { Textarea } from "../components/ui/textarea.js";
import { AgentSteps } from "../components/ui/agent-steps.js";
import { TypingDots } from "../components/ui/typing-dots.js";
import { t } from "../i18n/index.js";
import { useSideColumn } from "../shell/side-column.js";
import { cn } from "../lib/cn.js";
import { useUrlParam } from "../lib/url-param.js";
import { AddModelCredential } from "./model-credential-dialog.js";
import { ChatDecision, ChatItemCards, ModeBadge, useChatMode } from "./chat-decision.js";
import { type Said, type YourMessage, useChatConversation } from "./chat-conversation.js";
import { AttachImages, ComposerTray, SentImages, pastedFiles, useComposerImages, useImageDrop, withTextFiles } from "./chat-images.js";
import { RecentChats } from "./chat-recent.js";
import { ChatHeld } from "./chat-held.js";
import { ChatKeepGoing } from "./chat-keep-going.js";
import { ChatReply, ComposerFooter, Elapsed } from "./chat-parts.js";
import { NamedItems, useChatPicker } from "./chat-picker.js";
import { ChatStarters } from "./chat-starters.js";
import { ChatSuggestionsCard } from "./chat-suggestions-card.js";

// The Chat page (design 09-dashboard-chat): one centred column, the conversation above and the composer pinned under
// it, and the recent chats in a column at its right (below 1024px, in a panel a Button opens). It reads and writes through the generated typed client (web/src/api/generated.ts) only.

/** The composer grows from one line up to this many, then scrolls. */
const MAX_LINES = 8;

/** Within this many pixels of the end, the column counts as read to the end and follows new messages. */
const NEAR_END = 80;

/** The item a message is about (`/app/chat?item=<id>`), or null. */
const itemOf = (): string | null => new URLSearchParams(location.search).get("item");

/**
 * The address's `?draft=` as the message box takes it. Anyone can write a link, so characters that do not show (control,
 * direction and zero-width ones) are dropped: what the owner reads is all that Send sends.
 */
const draftText = (param: string | null): string => (param ?? "").replace(/(?![\n\t])[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, "").trim();

/**
 * The Chat page (design 09-dashboard-chat): the mark, one line and the starter cards while empty; your messages as bubbles on
 * the right, replies (and a failed send's error with Try again) as plain text on the left; the composer stays at the bottom while the conversation scrolls.
 */
export function ChatPage() {
  const session = useApi<Session>(API.session, false);
  const token = session.data?.csrf_token;
  // The query cache tells its observers a tick late, so the textarea is not given `value`: a controlled field that renders
  // a tick after the keystroke loses its caret. The field keeps what is typed; the cached draft is written beside it and
  // written back to the field only when it did not come from typing (a visit's return, Send, New chat).
  const typed = useRef<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const itemId = itemOf();
  const composer = useComposerImages();
  // The memory chip: on by default, so each turn gets the factory's rules and the owner's last decisions (chat.send memory).
  const [memory, setMemory] = useState(true);
  const { chat, update, kept, continuable, continueLast, openChat, openKept, newChat, removeChat, send, continueTurn, stop, mineBefore, keptSend, startEdit, regenerate, answerHeld, answerItem } = useChatConversation({
    token,
    itemId,
    memory,
    onSend: () => {
      follow.current = true;
    },
    onSwitch: (keepComposer) => {
      typed.current = null;
      follow.current = true;
      setMissed(false);
      picker.reset();
      if (!keepComposer) for (const i of composer.images) composer.remove(i.key);
    },
  });
  const text = chat.draft ?? "";
  const setText = (draft: string) => update((c) => ({ ...c, draft }));
  const putText = (draft: string) => {
    typed.current = null;
    setText(draft);
  };
  /** A picked skill's text, read once, as a chip in the tray; a refusal (over 16,000 characters) is the server's own words. */
  const addSkill = (name: string) =>
    void composer.addText(t("chat.skillName", { name }), () =>
      pluginsSkillsText({ name }).then((s) => s.text, (e) => {
        throw new Error((e instanceof HttpError && e.serverText) || t("chat.skillUnread", { name }));
      }));
  const picker = useChatPicker({
    field,
    text,
    setText: (draft) => {
      typed.current = draft;
      setText(draft);
    },
    addSkill,
    // A command is a message of its own: what was typed beside it, `rest`, stays in the box.
    run: (command, rest) => {
      void send(command, []);
      putText(rest);
    },
    canRun: token !== undefined && chat.pending === undefined && chat.reading === undefined,
  });
  // A reply landed while the column was scrolled up: "Jump to latest" shows until you reach the end again.
  const [missed, setMissed] = useState(false);
  const hint = useId();
  const drop = useImageDrop(composer.add);

  // From 1024px up the conversation scrolls in its own box beside the recent chats; below, the app's content column
  // scrolls (App.tsx `data-scroll-root`). Follow new messages only while it is read to its end.
  const wide = useWide(LG_PX);
  const chats = useSideColumn("sf.chat.recent");
  const box = useRef<HTMLDivElement>(null);
  const scroller = () => box.current ?? document.querySelector("[data-scroll-root]");
  useEffect(() => {
    const root = scroller();
    if (!root) return;
    const onScroll = () => {
      follow.current = root.scrollHeight - root.scrollTop - root.clientHeight < NEAR_END;
      if (follow.current) setMissed(false);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [wide]);
  useEffect(() => {
    const root = scroller();
    // To the very end: the newest message then sits just above the composer, not under it.
    if (root && follow.current) root.scrollTop = root.scrollHeight;
    else if (root) setMissed(true);
  }, [chat.key, chat.said.length, chat.pending]);

  const jumpToLatest = () => {
    const root = scroller();
    if (root) root.scrollTop = root.scrollHeight;
    follow.current = true;
    setMissed(false);
  };

  // A desktop (fine pointer) opens the empty chat ready to type; a touch screen keeps its keyboard closed.
  const readyToType = () => {
    if (typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches) field.current?.focus();
  };
  useEffect(() => {
    if (chat.said.length === 0) readyToType();
  }, []);

  // Opened with `?draft=`: its text goes into an empty composer, once, and only the owner sends it. It leaves the address
  // at once, so a later visit to this history entry does not fill the box again.
  const [linked, setLinked] = useUrlParam("draft");
  useEffect(() => {
    if (linked === null) return;
    setLinked(null);
    const draft = draftText(linked);
    if (draft === "") return;
    // Read inside the update: a chat the address names (`?session=`) opened in an effect before this one.
    update((c) => (c.draft ? c : { ...c, draft }));
    field.current?.focus();
  }, []);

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
   * A failed send reads as the chat's turn: where its answer would be, at the left. The text may hold one long
   * unbroken token (a request id, a path), so it breaks anywhere and Try again wraps under it when it runs out of room.
   */
  const errorRow = (m: YourMessage) => (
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
      {m.turn !== undefined && (
        <Button variant="secondary" size="sm" disabled={chat.pending !== undefined} onClick={() => void continueTurn(m.id, m.turn!)}>
          {t("chat.continueTurn")}
        </Button>
      )}
    </li>
  );

  /** Send is on with text or at least one read image, once every image is read. */
  /** The step the Working bar names: the one running, else the last. */
  const current = chat.pending?.steps.findLast((s) => s.state === "running") ?? chat.pending?.steps.at(-1);
  const canSend = (text.trim() !== "" || composer.ready > 0) && !composer.reading && chat.pending === undefined && chat.reading === undefined && token !== undefined;
  const submit = () => {
    if (picker.submit() || !canSend) return;
    const message = text.trim();
    typed.current = null;
    const editing = chat.editing;
    if (editing !== undefined) {
      void send(message, [], editing.id, editing);
      return;
    }
    const { images, files } = composer.take();
    void send(withTextFiles(files, message), images);
  };

  /** Edit: your newest message's text in the composer; Send then replaces it and its reply. */
  const edit = (m: YourMessage) => {
    putText(withoutContext(m.text));
    startEdit(m);
    field.current?.focus();
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedFiles(e);
    if (files.length === 0) return;
    e.preventDefault();
    composer.add(files);
  };

  /** The message Edit applies to (the pencil and ArrowUp): your newest, with text and no images, while no answer is pending. */
  const editable = (m: Said, at: number): m is YourMessage =>
    m.who === "you" && at === chat.said.findLastIndex((x) => x.who === "you") && m.text !== "" && !m.images && chat.pending === undefined;

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (picker.keyDown(e)) return;
    // Escape stops a pending answer, as the Stop button does; an IME's Escape only cancels the composition.
    if (e.key === "Escape") {
      if (chat.pending === undefined || e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      stop();
      return;
    }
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

  const empty = chat.said.length === 0;
  const setup = useChatMode();
  const [listOpen, setListOpen] = useState(false);
  const listButton = useRef<HTMLButtonElement>(null);
  const [, setItem] = useUrlParam("item");
  /** Another chat is not about the item this one was opened on: the address drops it. */
  const leaveItem = () => {
    setListOpen(false);
    setItem(null);
  };
  const retryOpen = () => {
    if (chat.sessionId !== undefined) void openChat(chat.sessionId);
  };
  const startNew = () => {
    leaveItem();
    newChat();
    readyToType();
  };
  const recent = (
    <RecentChats
      open={chat}
      kept={kept}
      onNew={startNew}
      onOpen={(sessionId) => {
        leaveItem();
        void openChat(sessionId);
        readyToType();
      }}
      onOpenKept={(key) => {
        leaveItem();
        openKept(key);
        readyToType();
      }}
      onRemove={removeChat}
      {...(wide && { column: chats })}
    />
  );
  const column = (
    <div className="relative mx-auto flex w-full max-w-[48rem] min-w-0 flex-1 flex-col">
      {/* No visible title (owner, 2026-11-28): the sidebar already says Chat. The h1 stays for screen readers. */}
      <h1 className="sr-only">{t("page.chat")}</h1>
      {/* The page's own action row at the top right, in the place of a header's actions, with no title beside it. */}
      {/* The mode Badge sits at the start of the row, above the conversation (decision 2). Below 1024px the row also holds what the column of recent chats does above it; with that column collapsed, its New chat. */}
      <div data-chat-actions className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-2 pb-3">
        <ModeBadge />
        {(!wide || chats.collapsed) && (
          <ButtonRow className="ml-auto">
            {!wide && (
              <Button ref={listButton} variant="secondary" aria-haspopup="dialog" title={t("chats.title")} onClick={() => setListOpen(true)}>
                <History aria-hidden className="size-4" />
                <span className="max-sm:sr-only">{t("chats.title")}</span>
              </Button>
            )}
            <Button variant="secondary" title={t("chat.newChat")} onClick={startNew}>
              <SquarePen aria-hidden className="size-4" />
              <span className="max-sm:sr-only">{t("chat.newChat")}</span>
            </Button>
          </ButtonRow>
        )}
      </div>
      {/* While a Keep going window runs: "Keeps going until <time>" and End now, above the conversation. */}
      <ChatKeepGoing token={token} />
      {/* Opened on an item (?item=): its Needs-you decision, first in the conversation (decisions 3 and 4). */}
      {itemId === null ? null : <ChatDecision key={itemId} item={itemId} token={token} />}
      {chat.reading !== undefined ? (
        <div className="flex-1">
          {chat.reading === "reading"
            ? <Loading label="loading.chat" onRetry={retryOpen} />
            : <ErrorNote error={t("chats.this")} onRetry={retryOpen} />}
        </div>
      ) : empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-6 py-4 sm:gap-8 sm:py-8">
          <ChatStarters canSend={token !== undefined && chat.pending === undefined} send={(message) => void send(message, [])} />
          {/* Its height is kept while the last chat is read, so the cards above do not move when the Button lands. */}
          <div className="flex min-h-8 flex-col items-center gap-2">
            {continuable && (
              <Button type="button" variant="ghost" onClick={() => void continueLast()}>
                {t("chat.continue")}
              </Button>
            )}
          </div>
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
                  <p data-raw className={cn(BUBBLE, "max-w-[85%] min-w-0 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere")}>
                    {withoutContext(m.text)}
                  </p>
                  )}
                  {m.text !== "" && (
                    <ButtonRow>
                      {editable(m, at) && (
                        <Button type="button" variant="ghost" size="icon" aria-label={t("chat.edit")} title={t("chat.edit")} onClick={() => edit(m)}>
                          <Pencil aria-hidden className="size-4" />
                        </Button>
                      )}
                      <CopyIcon value={withoutContext(m.text)} what={t("chat.copyYours")} />
                    </ButtonRow>
                  )}
                </li>
                {m.error !== undefined && !(chat.said[at + 1] as { partial?: true } | undefined)?.partial && errorRow(m)}
              </Fragment>
            ) : (
              <Fragment key={m.id}>
                <li data-from="chat" className="min-w-0 space-y-3">
                  <span className="sr-only">{t("chat.reply")}</span>
                  {m.steps && <AgentSteps steps={m.steps} />}
                  <ChatReply
                    text={m.text}
                    note={m.note}
                    stopped={m.stopped}
                    facts={m.facts}
                    {...(at === chat.said.length - 1 && !m.partial && mineBefore(at) !== undefined && { regenerate: { onClick: () => regenerate(at), disabled: chat.pending !== undefined } })}
                  />
                  {/* The suggestions the turn read, under its reply: answered from their own rows, never by a chat turn. */}
                  {m.suggestions && <ChatSuggestionsCard rows={m.suggestions} token={token ?? null} />}
                  {/* The items the turn named, as cards built from store rows: a button sends only on the owner's click. */}
                  {m.items && <ChatItemCards items={m.items} token={token} sent={m.sent} onSent={(item, result) => answerItem(m.id, item, result)} />}
                  {/* The writes the turn held: Cancel and Confirm under the reply, never the held write's id. */}
                  {m.held && <ChatHeld held={m.held} token={token} onAnswered={(id, state) => answerHeld(m.id, id, state)} />}
                </li>
                {m.partial && !(chat.said[at + 1] as { partial?: true } | undefined)?.partial && keptSend(at) !== undefined && errorRow(keptSend(at)!)}
              </Fragment>
            ),
          )}
          {chat.pending && (
            <li data-from="chat" className="min-w-0 space-y-3">
              <AgentSteps steps={chat.pending.steps} />
              {chat.pending.text === "" ? <TypingDots label={t("chat.answering")} /> : <ChatReply text={chat.pending.text} streaming />}
            </li>
          )}
        </ol>
      )}
      {/*
        Pinned to the bottom of the scrolling column; the page's colour behind it, faded in above it, hides the messages
        scrolling under. The safe-area inset keeps it above a phone's home indicator. With see-through panels the
        colour and the fade go, and the message box (a `panel`) blurs the messages behind it.
      */}
      <form
        className="sticky bottom-0 bg-bg pt-2 pb-[env(safe-area-inset-bottom)] before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-linear-to-t before:from-bg see-through:bg-transparent see-through:before:hidden"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        {...drop.handlers}
      >
        {/* Out of the flow, just above the composer: it moves neither the composer nor the conversation. */}
        {missed && (
          <Button type="button" variant="ghost" size="icon" aria-label={t("chat.jumpLatest")} title={t("chat.jumpLatest")} className={cn(FLOAT_FILL, "absolute bottom-full left-1/2 z-10 -translate-x-1/2 -translate-y-2 rounded-pill!")} onClick={jumpToLatest}>
            <ArrowDown aria-hidden className="size-4" />
          </Button>
        )}
        {picker.confirm}
        <ComposerTray images={composer.images} remove={composer.remove} />
        <NamedItems text={text} />
        <div data-dropping={drop.dragging || undefined} className={cn("panel relative", COMPOSER_PANEL, drop.dragging && "ring-2 ring-focus")}>
          {picker.list}
          <AttachImages add={composer.add} disabled={chat.pending !== undefined} className="absolute bottom-1.5 left-2 rounded-pill!" />
          <Textarea
            ref={field}
            aria-label={t("chat.field")}
            aria-describedby={hint}
            placeholder={t("chat.placeholder")}
            rows={1}
            // The hint stays on one line: WebKit does not count a wrapped one in the box's height, so it was cut on a phone.
            className={cn(COMPOSER_INNER, "block w-full resize-none bg-transparent! py-3 pr-14 pl-12 leading-5 shadow-sm placeholder:truncate")}
            defaultValue={text}
            {...picker.props}
            onChange={(e) => {
              picker.typed();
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
          <div data-working className="flex items-center gap-3 pt-2">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-text">{t("chat.working")}</p>
              {current !== undefined && <p data-working-step data-raw className="truncate text-sm text-text-2">{current.label}</p>}
              <Elapsed startedAt={chat.pending.startedAt} writing={chat.pending.text !== ""} />
            </div>
            <Button type="button" variant="secondary" size="md" onClick={stop}>
              {t("chat.stop")}
            </Button>
          </div>
        )}
        <ComposerFooter project={setup?.project} model={setup?.model} hint={hint} memory={{ on: memory, toggle: () => setMemory((m) => !m) }} />
      </form>
    </div>
  );
  if (wide) {
    return (
      <div data-page-fill className="relative flex-1">
        {/* The whole content area, over <main>'s padding: each column scrolls by itself, so both stay in view. */}
        <div className="absolute -inset-4 flex">
          <div ref={box} data-chat-scroll className={cn("flex min-w-0 flex-1 flex-col overflow-y-auto p-4", chats.collapsed && "px-14")}>{column}</div>
          {/* Collapsed, only its toggle is left, over the conversation's side padding, which makes room for it. */}
          <nav aria-label={t("chats.title")} className={cn("flex flex-col p-4 pb-0", chats.collapsed ? "absolute top-0 right-0" : "w-72 shrink-0 border-l border-border")}>{recent}</nav>
        </div>
      </div>
    );
  }
  return (
    <div data-page-fill className="flex w-full min-w-0 flex-1">
      {column}
      {listOpen && (
        <ModalPanel title={t("chats.title")} size="md" onClose={() => setListOpen(false)} returnFocusTo={listButton}>
          {recent}
        </ModalPanel>
      )}
    </div>
  );
}
