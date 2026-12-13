import { useQuery } from "@tanstack/react-query";
import { SquarePen, Trash2 } from "lucide-react";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { withoutContext } from "../../../src/shared/chat-context.js";
import { chatsRecent } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { SUB_TITLE } from "../components/ui/card.js";
import { FOCUS, FOCUS_SHAPE } from "../components/ui/control.js";
import { Dialog } from "../components/ui/dialog.js";
import { ListRow, ROW_TITLE } from "../components/ui/list-row.js";
import { EmptyState } from "../components/ui/notice.js";
import { ErrorNote, HOVER_FILL, Loading } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { localClock, localDateTime, localShortDate } from "../lib/format.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { type SideColumn, SideToggle } from "../shell/side-column.js";
import { type Conversation, RECENT } from "./chat-conversation.js";

// The list of recent chats (design 09-dashboard-chat): chats.recent's rows by day, New chat above them. The Chat page
// places it: a column from 1024px up, a ModalPanel below. A chat this tab sent in shows at once, before the server lists it.

/** The rows asked for: a few days of chats without a page of its own; the line under the list says when there are more. */
const SHOWN = 50;

/** One row: a stored chat (`session`), one this tab holds (`here`), or both. */
interface Row { session?: string | undefined; here?: Conversation | undefined; title: string; at: string }

/** A stored title as the list shows it; a text the API withheld says so in words, never its marker. */
const titleOf = (preview: string | null): string => (preview === null ? t("chats.untitled") : preview.startsWith("[withheld: ") ? t("chats.hidden") : preview);

/** Your first message in words, for a chat the server does not list yet. */
const firstWords = (c: Conversation): string =>
  c.said.flatMap((m) => (m.who === "you" ? [withoutContext(m.text).replace(/\s+/g, " ").trim()] : [])).find((x) => x !== "") ?? t("chats.untitled");

/** The rows under Today, Yesterday and Earlier by the viewer's own days, each group in the order given; empty groups are left out. */
export function byDay<T extends { at: string }>(rows: readonly T[], now: number): { title: "chats.today" | "chats.yesterday" | "chats.earlier"; rows: T[] }[] {
  const d = new Date(now);
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const yesterday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
  const of = (from: number, to: number) => rows.filter((r) => Date.parse(r.at) >= from && Date.parse(r.at) < to);
  return [
    { title: "chats.today" as const, rows: of(today, Infinity) },
    { title: "chats.yesterday" as const, rows: of(yesterday, today) },
    { title: "chats.earlier" as const, rows: of(-Infinity, yesterday) },
  ].filter((g) => g.rows.length > 0);
}

function ChatRow({ row, time, current, onOpen, onRemove }: { row: Row; time: string; current: boolean; onOpen: () => void; onRemove: (li: HTMLLIElement) => void }) {
  const last = row.here?.said.findLast((m) => m.who === "you");
  const details = row.here?.pending
    ? <span>{t("chats.answering")}</span>
    : last?.who === "you" && last.error !== undefined
      ? <span className="text-failed">{t("chats.unanswered")}</span>
      : <time dateTime={row.at} title={localDateTime(row.at)}>{time}</time>;
  const answering = row.here?.pending !== undefined;
  // A plain click opens the chat in place; a click with a key (a new tab) is the browser's, as on any link.
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen();
  };
  return (
    <ListRow
      aria-current={current ? "true" : undefined}
      className={cn(
        // The title is a 24px line (a link's smallest target), not ListRow's 20px: the bin is pulled up 4px, not 6px, to
        // be level with it, which also keeps the bin inside the row's 4px padding.
        "group/chat relative gap-1! px-2! py-1! [&>[data-row-menu]]:-mt-1",
        FOCUS_SHAPE,
        HOVER_FILL,
        current && "bg-sidebar-active before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-nav-active",
      )}
      title={
        <Link
          href={`${BASE}chat${row.session === undefined ? "" : `?session=${encodeURIComponent(row.session)}`}`}
          title={row.title}
          onClick={click}
          data-row-title
          data-raw
          // The link's box covers the row, so all of it opens the chat.
          className={cn(ROW_TITLE, FOCUS, "min-h-6 leading-6 after:absolute after:inset-0", current && "font-medium")}
        >
          {row.title}
        </Link>
      }
      details={details}
      menu={
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("chats.remove", { title: row.title })}
          title={answering ? t("chats.removeAnswering") : t("chats.removeTip")}
          disabled={answering}
          onClick={(e) => onRemove(e.currentTarget.closest("li")!)}
          // Above the link that covers the row. Quiet until the row is hovered or has the keyboard focus; a touch screen
          // has neither, so there it always shows, and its press area is 44px, inside the row: none of it over the row above.
          className={cn(
            "relative z-10 text-text-2 pointer-coarse:before:absolute pointer-coarse:before:-inset-x-1.5 pointer-coarse:before:top-0 pointer-coarse:before:-bottom-3",
            "[@media(hover:hover)]:opacity-0 group-hover/chat:opacity-100 group-has-[:focus-visible]/chat:opacity-100",
          )}
        >
          <Trash2 aria-hidden className="size-4" />
        </Button>
      }
    />
  );
}

/**
 * New chat, then the chats by day, the open one marked. `open` is the conversation on the page and `kept` the others
 * this tab has: one being answered says so, and one the server does not list yet (its first answer is on its way, or
 * did not come) is listed from here, so it can always be opened again. Remove asks first, since it cannot be undone;
 * then the focus goes to the next chat's row, else the one before it, else New chat.
 */
export function RecentChats({ open, kept, onNew, onOpen, onOpenKept, onRemove, column }: {
  open: Conversation;
  kept: readonly Conversation[];
  onNew: () => void;
  onOpen: (sessionId: string) => void;
  onOpenKept: (key: number) => void;
  /** Removes a chat for good; answers why not, or null once it is gone. */
  onRemove: (chat: { session?: string | undefined; key?: number | undefined }) => Promise<string | null>;
  /** Set where the list is a column that can be collapsed; collapsed, only its toggle shows. */
  column?: SideColumn;
}) {
  const id = useId();
  const [asking, setAsking] = useState<{ row: Row; li: HTMLLIElement } | null>(null);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const focusNext = useRef<HTMLElement | null>(null);
  const ask = (next: typeof asking) => {
    setRefused(null);
    setAsking(next);
  };
  const remove = async () => {
    if (asking === null || sending) return;
    // Read now: by the time the answer is back the row may have left the list.
    const rows = [...(list.current?.querySelectorAll("li") ?? [])];
    const at = rows.indexOf(asking.li);
    const next = (rows[at + 1] ?? rows[at - 1])?.querySelector("a") ?? newButton.current;
    setSending(true);
    const why = await onRemove({ session: asking.row.session, key: asking.row.here?.key });
    setSending(false);
    if (why !== null) return setRefused(why);
    focusNext.current = next;
    ask(null);
  };
  // After the dialog is gone: closing, it gives the focus back to the Remove button of a row that is leaving.
  useEffect(() => {
    if (asking !== null) return;
    focusNext.current?.focus();
    focusNext.current = null;
  }, [asking]);
  const q = useQuery({ queryKey: RECENT, queryFn: () => chatsRecent({ limit: SHOWN }) });
  const stored = q.data?.chats ?? [];
  const here = [open, ...kept];
  const rows: Row[] = [
    ...here
      .filter((c) => c.sentAt !== undefined && c.said.length > 0 && !stored.some((s) => s.session_id === c.sessionId))
      .map((c) => ({ session: c.sessionId, here: c, title: firstWords(c), at: new Date(c.sentAt!).toISOString() })),
    ...stored.map((s) => ({ session: s.session_id, here: here.find((c) => c.sessionId === s.session_id), title: titleOf(s.preview), at: s.last_at })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex shrink-0 gap-2">
        {!column?.collapsed && (
          <Button ref={newButton} variant="secondary" className="min-w-0 flex-1" onClick={onNew}>
            <SquarePen aria-hidden className="size-4" />
            {t("chat.newChat")}
          </Button>
        )}
        {column && <SideToggle side="right" column={column} name={t("chats.title")} title={t(column.collapsed ? "chats.show" : "chats.hide")} controls={id} />}
      </div>
      <div ref={list} id={id} hidden={column?.collapsed} data-chat-list className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-1 pb-4">
        {q.isError && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
        {q.isPending && <Loading label="loading.chats" rows={6} onRetry={() => void q.refetch()} />}
        {q.data && rows.length === 0 && <EmptyState title={t("chats.none")} />}
        {/* The days are counted from the last read, which comes again when the window gets the focus. */}
        {byDay(rows, Math.max(q.dataUpdatedAt, open.sentAt ?? 0) || Date.now()).map((g) => (
          <section key={g.title} aria-label={t(g.title)} className="space-y-1">
            <h3 className={cn(SUB_TITLE, "px-2")}>{t(g.title)}</h3>
            <ul className="space-y-0.5">
              {g.rows.map((row) => (
                <ChatRow
                  key={row.session ?? row.here?.key}
                  row={row}
                  time={g.title === "chats.earlier" ? localShortDate(row.at) : localClock(row.at)}
                  current={row.here === open}
                  onOpen={() => (row.session !== undefined ? onOpen(row.session) : row.here !== open && onOpenKept(row.here!.key!))}
                  onRemove={(li) => ask({ row, li })}
                />
              ))}
            </ul>
          </section>
        ))}
        {q.data && q.data.total > stored.length && <p className="px-2 text-xs text-pretty text-text-2">{t("chats.newest", { shown: stored.length, total: q.data.total })}</p>}
      </div>
      {asking !== null && (
        <Dialog
          title={t("chats.removeTitle", { title: asking.row.title })}
          consequence={t("chats.removeConsequence")}
          confirmLabel={t("chats.removeConfirm")}
          confirmDisabled={sending}
          danger
          error={refused}
          onConfirm={() => void remove()}
          onClose={() => ask(null)}
        />
      )}
    </div>
  );
}
