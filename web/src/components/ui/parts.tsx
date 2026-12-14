import { Children, Fragment, type ReactNode, createContext, isValidElement, useContext, useEffect, useState } from "react";
import type { MessageKey } from "../../i18n/en.js";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { HttpError } from "../../api/client.js";
import { Button } from "./button.js";
import { Disclosure } from "./disclosure.js";

// Small shared pieces for the pages: a data table and the loading and error states. Plain Tailwind; no component
// library. Blocks are Card (card.tsx), badges Badge (badge.tsx), empty lists EmptyState (notice.tsx).

/** Tailwind's `sm` breakpoint: below it every Table is a list of cards. */
export const SM_PX = 640;

/** Tailwind's `lg` breakpoint: from it up the sidebar shows its words and Chat its column of recent chats. */
export const LG_PX = 1024;

/** True at `from` (`sm`) and up; follows the window's width as it changes. */
export function useWide(from: number = SM_PX): boolean {
  const read = () => typeof window === "undefined" || window.innerWidth >= from;
  const [wide, setWide] = useState(read);
  useEffect(() => {
    const on = () => setWide(read());
    on();
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  return wide;
}

/**
 * A bordered list box inside a Card (the Work tree, a Table's cards): from `sm` up a 1px `border` box with the row radius; below it
 * only its top and bottom lines, square, so a phone does not draw the Card's border and padding and then the box's
 * border again 16px inside it (Work at 390px, 2026-11-24). Its rows drop their side padding below `sm` to match.
 */
export const LIST_BOX = "rounded-row border border-border max-sm:rounded-none max-sm:border-x-0";

const TableMode = createContext<{ head: readonly string[]; cards: boolean }>({ head: [], cards: false });

/**
 * A data table at `sm` and up; below it, one card per row with no horizontal scroll: the first cell is the
 * card's title, the second sits under it, the rest are listed with their column names. Rows are `Tr`, cells `Td`.
 * `numeric[i]` right-aligns the i-th column's heading to sit over its numbers.
 */
export function Table({ head, children, label, numeric }: { head: readonly string[]; children: ReactNode; label: string; numeric?: readonly boolean[] }) {
  const wide = useWide();
  if (!wide) {
    return (
      <TableMode.Provider value={{ head, cards: true }}>
        <ul aria-label={label} data-cards className={cn("divide-y divide-border", LIST_BOX)}>
          {children}
        </ul>
      </TableMode.Provider>
    );
  }
  return (
    <div className="overflow-x-auto rounded-control border border-border">
      <table aria-label={label} className="w-full text-left text-sm">
        <thead className="bg-bg text-xs text-text-2">
          <tr>
            {head.map((h, i) => (
              <th key={h} scope="col" className={cn("px-3 py-2 font-medium whitespace-nowrap", numeric?.[i] && "text-right")}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">{children}</tbody>
      </table>
    </div>
  );
}

/** A row's hover: the hover fill in the row radius. For a row that is pressed or opens something, in any list. */
export const ROW_HOVER = "rounded-row hover:bg-surface-2";

/** The hover fill alone, for a control or row whose radius is already its own. */
export const HOVER_FILL = "hover:bg-surface-2";

/** The one selected tint of the shell: the open page in the rail, the open tab in the second column, the open chat. */
export const CURRENT = "bg-selected text-accent";

/** ROW_HOVER for a row that opens something beside it: the fill stays while that is open. */
export const ROW_OPEN = "rounded-row hover:bg-surface-2 aria-expanded:bg-surface-2";

// Shapes a page draws inside its blocks. As below, each holds the shape and fill alone; size, padding and a border that
// follows a state stay in the view. A view writes none of these classes itself (tests/design-system.test.ts).

/** Code, command output or a diff in a block of its own. */
export const CODE_BLOCK = "rounded-control bg-surface-2 font-mono text-xs";

/** Lines of a file shown inside a box that has the neutral fill, so they stand on the surface. */
export const FILE_BOX = "rounded-control bg-surface";

/** A box of details opened inside a row. */
export const DETAIL_BOX = "rounded-control bg-surface-2";

/** The empty part of a bar that shows a share. */
export const TRACK = "rounded-control bg-surface-2";

/** A value of a list, as a small chip. */
export const TAG = "rounded-control bg-surface-2";

/** A colour in a chart's legend. */
export const SWATCH = "size-3 rounded-control";

/** A run's bar in a timeline, and the link laid over it. */
export const TIMELINE_BAR = "rounded-control";
export const TIMELINE_LINK = "rounded-control";

/** An item's box in the dependency graph; its fill follows the stage. */
export const GRAPH_NODE = "rounded-control border border-border-strong";

/** Text opened inside a row, framed with no fill. */
export const BOX_FRAME = "rounded-control border border-border";

/** What floats over the message box: the picker, and the command it asks about. */
export const FLOAT_BOX = "rounded-box bg-surface";

/** A screenshot in the page. */
export const IMAGE_FRAME = "rounded-control border border-border";

// The boxes of Chat and of a decision (RFC 0027 §4 U3): a block takes the card radius, an item or a pane inside one the
// row radius. Each holds the shape alone; padding, width and a border that follows a state stay in the view.

/** The owner's chat message. */
export const BUBBLE = "rounded-card bg-surface-2";

/** The owner's message in an item's thread, where every message has a frame. */
export const BUBBLE_OWNER = "rounded-card border border-border bg-surface-2";

/** A message in an item's thread, a worker process or a group of failed runs. */
export const MESSAGE_FRAME = "rounded-row border border-border";

/** A block in the conversation: an item's decision, its card, the bulk card, a held write. */
export const CHAT_BLOCK = "rounded-card border border-border-strong";

/** A proposal to confirm, inside a decision. */
export const CHAT_ITEM = "rounded-row border border-border-strong";

/** The box that asks for a decision on an item's page. */
export const DECISION_CARD = "rounded-card border border-border-strong bg-surface text-text-1";

/** The message box, and its text field, whose own radius and fill it replaces. */
export const COMPOSER_PANEL = "rounded-card";
export const COMPOSER_INNER = "rounded-card!";

/** The fill of a ghost Button that floats over the conversation. */
export const FLOAT_FILL = "bg-surface-2!";

/** An attached file in the composer, beside the image thumbnails. */
export const CHIP = "rounded-row bg-surface-2";

/** An image shown large in its panel. */
export const PREVIEW_IMAGE = "rounded-card";

/** A transcript's step, the pane inside it, the run's outcome and a picker's option; their fill and border follow the state. */
export const INSET_ROW = "rounded-row";

/** The neutral fill, for a box whose other states have a tone. */
export const FILL_2 = "bg-surface-2";

/** The selected row (`current`): the `selected` fill with accent text, and a 2px `nav-active` bar at its start. The one place besides a pressed Button where text is in the accent. */
// Written out whole so Tailwind finds each class: on a <tr> the bar is drawn by its first cell.
const CURRENT_TR = "bg-selected text-accent [&>td:first-child]:shadow-[inset_2px_0_0_var(--color-nav-active)]";
const CURRENT_LI = "bg-selected text-accent shadow-[inset_2px_0_0_var(--color-nav-active)]";

/**
 * One row of a Table: a `<tr>`, or a card below `sm`. Data attributes go on either. `current` marks the row the page
 * shows details of (`aria-current="true"`, the selected-row fill and bar); its height does not change.
 */
export function Tr({ children, current = false, ...attrs }: { children: ReactNode; current?: boolean } & { [data: `data-${string}`]: string | undefined }) {
  const { head, cards } = useContext(TableMode);
  const mark = current ? { "aria-current": "true" as const } : {};
  if (!cards) return <tr {...attrs} {...mark} className={current ? CURRENT_TR : undefined}>{children}</tr>;
  // Cells left out with `cond && <Td>` are dropped here, as they are from `head`.
  const [title, ...cells] = Children.toArray(children);
  const [under, ...rest] = cells;
  return (
    // No side padding: below `sm` the list box has no side border (LIST_BOX), so a card's text starts on the Card's
    // content edge; the current card keeps 12px so its bar does not touch the text.
    <li {...attrs} {...mark} className={cn("min-w-0 py-2 text-sm", current ? cn(CURRENT_LI, "px-3") : "px-0")}>
      <div className="min-w-0 font-medium wrap-anywhere">{title}</div>
      {under !== undefined && <div className="mt-1 min-w-0">{under}</div>}
      {rest.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-xs">
          {rest.map((cell, i) => (
            // A cell with nothing in it (a reset that does not apply) is not listed, so no label stands alone.
            isValidElement<{ children?: ReactNode }>(cell) && (cell.props.children === undefined || typeof cell.props.children === "boolean" || cell.props.children === null) ? null : isValidElement<{ unlabelled?: boolean }>(cell) && cell.props.unlabelled ? (
              // A cell that names itself (a "Details" disclosure, a "Reset" button) gets no column label beside it.
              <dd key={i} className="col-span-2 min-w-0">{cell}</dd>
            ) : (
              <Fragment key={i}>
                <dt className="text-text-2">{head[i + 2] ?? ""}</dt>
                <dd className="min-w-0">{cell}</dd>
              </Fragment>
            )
          ))}
        </dl>
      )}
    </li>
  );
}

/**
 * A card cell (design 09-dashboard-components, 2026-11-24): it may shrink below its content (`min-w-0`), prose wraps
 * anywhere so a long word cannot widen it (`wrap-anywhere`; `break-words` leaves an inline-block link as wide as its
 * longest word), no link is wider than the cell, and an identifier link (`a[data-id]`, its full value in its text and
 * `title`) stays on one line cut with an ellipsis.
 */
export const CARD_CELL = "min-w-0 wrap-anywhere [&_a]:max-w-full [&_a[data-id]]:truncate [&_a[data-id]]:align-bottom";

/**
 * A table cell's content box (design 09-dashboard-components, 2026-11-24): its first line is the row's one 32px line,
 * 8px under the cell's top, so text, Badges, Switches and buttons in every cell of a row share one centre line (24px
 * down) and a single-line row is 49px. Text gets 6px above it (its 20px line centred in the 32px one) and keeps that
 * offset when it wraps, so a control in another cell stays level with the first line. A 32px control (an icon or md
 * Button) starts at the top, a 28px one (a small Button, a copyable ID) 2px down and a Switch (24px) 4px down.
 * A link (24px tall, link-style.ts) is centred on its own text line by equal padding, taken back by its margin, so the
 * extra height neither lowers it against the other cells nor makes the row taller, whatever the font or line height.
 */
export const CELL_LINE = "min-w-0 py-1.5 has-[button.min-h-8,button.size-8]:py-0 has-[button.min-h-7]:py-0.5 has-[[role=switch]]:py-1 [&_a.min-h-6]:-my-[calc((1.5rem-1lh)/2)] [&_a.min-h-6]:py-[calc((1.5rem-1lh)/2)]";

/** `unlabelled`: in a card, the cell shows without its column's name, for a cell whose control already says it. */
export function Td({ children, className, unlabelled: _unlabelled, ...attrs }: { children?: ReactNode; className?: string; unlabelled?: boolean } & { [data: `data-${string}`]: string | undefined }) {
  const { cards } = useContext(TableMode);
  // In a card the cell wraps: the table's column widths, no-wrap and break-words (CARD_CELL's wrap-anywhere wins) are dropped.
  if (cards) return <div {...attrs} className={cn(CARD_CELL, className?.split(/\s+/).filter((c) => !/^((min-|max-)?w-|whitespace-nowrap$|break-words$)/.test(c)).join(" "))}>{children}</div>;
  return (
    <td {...attrs} className={cn("px-3 py-2 align-top", className)}>
      <div data-cell-line className={CELL_LINE}>{children}</div>
    </td>
  );
}

/** After this long the placeholder shows what it waits for and for how long (design 09-dashboard-shell, 2026-11-19). */
const LOADING_BARS_MS = 1_000;
/** After this long the placeholder gives up: the error with Retry. */
const LOADING_TIMEOUT_MS = 30_000;

/**
 * The one placeholder while a read is in flight: row-shaped bars for about 1 s, then "<label>: Still loading… (n s)"
 * under them, then after 30 s the ErrorNote with Retry. Retry calls `onRetry` and starts the steps again. `label` names
 * what it waits for (an i18n key, e.g. "loading.plugins": "Plugin list").
 */
export function Loading({ rows = 3, label, onRetry }: { rows?: number; label: MessageKey; onRetry: () => void }) {
  const [started, setStarted] = useState(() => Date.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [started]);
  const elapsed = now - started;
  if (elapsed >= LOADING_TIMEOUT_MS) {
    const retry = () => {
      const at = Date.now();
      setStarted(at);
      setNow(at);
      onRetry();
    };
    return <ErrorNote error={new Error(t("loading.timedOut", { label: t(label) }))} onRetry={retry} />;
  }
  return (
    <div aria-busy="true" aria-label={t(label)} className="space-y-2">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-8 rounded-control bg-surface-2" />
      ))}
      {elapsed >= LOADING_BARS_MS && (
        <p role="status" className="text-sm text-text-2">
          {t(label)}: {t("loading.still", { n: Math.floor(elapsed / 1_000) })}
        </p>
      )}
    </div>
  );
}

/** The status and the server's text (else the route) of a refused read, behind "Details". */
export function ErrorDetails({ error }: { error: HttpError }) {
  return (
    <Disclosure summary={t("details.raw")} className="w-full">
      <p className="break-words font-mono text-xs">{error.status}: {error.serverText ?? error.url}</p>
    </Disclosure>
  );
}

/** A read's error; with `onRetry`, a Retry button beside it. Without, the note alone as it always was. */
export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const server = error instanceof HttpError;
  const text = server ? (error.serverText ?? t("common.failed")) : t("common.couldNotLoad", { message: error instanceof Error ? error.message : String(error) });
  const tone = "rounded-control bg-pill-bad-bg px-3 py-2 text-sm text-pill-bad-fg";
  const details = server && <ErrorDetails error={error} />;
  if (!onRetry) return <div role="alert" className={tone}><p>{text}</p>{details}</div>;
  return (
    <div role="alert" className={cn("flex flex-wrap items-center gap-2", tone)}>
      <p className="min-w-0 flex-1 break-words">{text}</p>
      <Button size="sm" onClick={onRetry}>{t("loading.retry")}</Button>
      {details}
    </div>
  );
}

/** The flags of a route that answers from the server's stored result (GET /api/v1/health, /api/v1/plugins). */
export interface StoredFlags {
  /** No result yet: keep the placeholder. */
  pending?: boolean;
  /** No good result: the last refresh failed. */
  failed?: boolean;
  /** A newer result is on its way. */
  refreshing?: boolean;
}

/** While `on` (a stored result still pending or refreshing on the server), reads again every second. */
export function useRefetchWhile(on: boolean, refetch: () => unknown): void {
  useEffect(() => {
    if (!on) return;
    const tick = setInterval(() => void refetch(), LOADING_BARS_MS);
    return () => clearInterval(tick);
  }, [on, refetch]);
}
