import { Plus } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { Link } from "../../nav.js";
import { DISABLED, FOCUS } from "./control.js";
import { KeyValue, type KeyValueItem } from "./key-value.js";

// A page block: the surface, a 1px border, the card radius, 24px of padding (16px below `sm`) and no shadow, with
// an optional title, count, badge, action and facts. design-system/components.md "Card".

/** The section title's type role (tokens.json `type-roles.section-title`): Card's title and a CardSection's. */
export const CARD_TITLE = "text-balance text-base font-semibold";

/** A page block's padding: 24px, 16px below `sm`. Card's, and any other page-level box's (the item page's decision card). */
export const CARD_PAD = "p-4 sm:p-6";

/**
 * The one reading width of an intro (a card's, the PageHeader description, a Notice's, a group's line): 32rem (512px).
 * A fixed length, not `max-w-prose` (65ch), whose width follows the font size, so a text-xs line wrapped at 440px
 * and a text-sm one at 510px on the same page.
 */
export const READ_WIDTH = "max-w-lg";

/**
 * A block's intro paragraph, right under its title row (16px above it from the title row, 16px below it to the
 * content): `text-sm` `text-2` at the reading width, the PageHeader description's type. Every card intro uses it.
 */
export const CARD_INTRO = `mb-4 ${READ_WIDTH} text-sm text-pretty text-text-2`;

/** A sub-group's heading (an h3): a CardSection's title, and every other h3 on a page (a day, a group of rows). */
export const SUB_TITLE = "text-xs font-medium text-text-2";

/**
 * The title row: the heading, the count beside it, the badge and the action at the end. Nothing when there is none of
 * them. With a badge the row never wraps: a long title takes more lines beside it, so the badge keeps the top right.
 */
function TitleRow({ as: Heading, title, count, badge, action, live }: { as: "h2" | "h3"; title?: string | undefined; count?: number | undefined; badge?: ReactNode; action?: ReactNode; live?: boolean | undefined }) {
  if (title === undefined && count === undefined && !badge && !action) return null;
  return (
    <div className={cn("flex items-baseline gap-x-2 gap-y-2", badge ? "wrap-anywhere *:min-w-0" : "flex-wrap", Heading === "h2" ? "mb-4" : "mb-2")}>
      {title !== undefined && <Heading aria-live={live ? "polite" : undefined} className={Heading === "h2" ? CARD_TITLE : SUB_TITLE}>{title}</Heading>}
      {count !== undefined && <span className="text-sm text-text-3 tabular-nums">{count}</span>}
      {(badge || action) && <div className={cn("ml-auto", badge ? "flex shrink-0 items-center gap-2" : undefined)}>{badge}{action}</div>}
    </div>
  );
}

/**
 * A grid of Cards that each stand for one thing: one column, each at its own height, and two from `lg`, where the Cards
 * of a row are equally tall. `*:mt-0` drops each Card's own top margin.
 */
export const CARD_GRID = "grid gap-4 *:mt-0 lg:grid-cols-2";

/**
 * Facts sit at the foot. On a phone a long value wraps, as no Card is beside it to stay level with and there is no
 * hover for its tooltip; from 384px the first column is a little wider, so "Weekly on Mon at 09:00" fits its line.
 */
const FACTS = "mt-auto max-sm:[&_dd]:h-auto max-sm:[&_dd]:whitespace-normal min-[24rem]:max-sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]";

/** A compact Card's long fact wraps up to `xl`: its two columns on a tablet are as narrow as a phone. */
const COMPACT_FACTS = "max-xl:[&_dd]:h-auto max-xl:[&_dd]:whitespace-normal";

/** What pressing a Card's title does: the Card's `selected` state, and the button's name. */
interface CardSelect {
  selected: boolean;
  onSelect: () => void;
  label: string;
}

/** A selectable Card's title: 32px tall, cut on one line; the whole title is its tooltip. */
const SELECT_TITLE = `inline-flex min-h-8 max-w-full items-center rounded-control text-left hover:underline ${FOCUS}`;

/**
 * The head of a Card that stands for one thing: the title, the badge at the top right, then the action, and the
 * description under them. Below `sm` the action sits on the description's line and the title's line is its own but for
 * the badge, however wide the action is.
 */
const HEAD =
  "mb-4 grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 sm:[grid-template-areas:'title_badge_action'_'text_text_text']";

/**
 * A compact Card's head: the title, the badge after it and the action on one line at every width, then the description
 * over the whole width. The title wraps, and the badge drops under it, before the action moves.
 */
const COMPACT_HEAD = "mb-2 grid grid-cols-[minmax(0,1fr)_auto] gap-x-2";

function CardHead({ title, href, select, description, badge, action, compact }: { title: string; href: string | undefined; select: CardSelect | undefined; description: ReactNode; badge: ReactNode; action: ReactNode; compact: boolean }) {
  const heading = (
    <h2 className={cn(CARD_TITLE, "flex min-w-0 items-center wrap-anywhere", !compact && "min-h-8 [grid-area:title]")}>
      {select ? (
        <button type="button" aria-pressed={select.selected} aria-label={select.label} title={title} className={SELECT_TITLE} onClick={select.onSelect}>
          <span className="truncate">{title}</span>
        </button>
      ) : href !== undefined ? <Link href={href} className="py-0.5 underline">{title}</Link> : title}
    </h2>
  );
  if (compact) {
    return (
      <div className={COMPACT_HEAD}>
        <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {heading}
          {badge && <div className="flex items-center gap-1 xl:ml-auto">{badge}</div>}
        </div>
        <div className="flex min-h-8 items-center gap-2 self-start">{action}</div>
        {description && <div data-description className="col-span-2 min-w-0 text-xs text-text-2">{description}</div>}
      </div>
    );
  }
  return (
    <div className={cn(HEAD, badge ? "[grid-template-areas:'title_title_badge'_'text_action_action']" : "[grid-template-areas:'title_title_title'_'text_action_action']")}>
      {heading}
      {badge && <div className="flex items-center gap-1 justify-self-end [grid-area:badge]">{badge}</div>}
      {action && <div className="flex min-h-8 items-center gap-2 self-start justify-self-end [grid-area:action]">{action}</div>}
      {description && <div data-description className="mt-1 min-w-0 text-xs text-text-2 [grid-area:text]">{description}</div>}
    </div>
  );
}

/**
 * A titled block on a page: a region named by its `label`, else by its `title` (an h2). The count shows beside the
 * title; the badge, then the action, sit at the end of the title row. `live` announces a title that changes (the
 * calendar's period). `facts` are label and value pairs two to a row, above the body if there is one; they sit at the
 * card's foot, so in a grid of cards they stay level when one title takes two lines.
 *
 * A Card that stands for one thing has a `description` under its title (CardHead). `select` makes its title the button
 * that selects it: the selected Card is `aria-current` with the `selected` fill and an accent outline, drawn over the
 * border so nothing moves; `href` makes the title a link. `compact` is for a long grid (COMPACT_HEAD): 16px of padding at every width.
 */
export function Card({ title, label, count, badge, action, description, select, href, compact = false, facts, id, live, children }: {
  title?: string; label?: string; count?: number | undefined; badge?: ReactNode; action?: ReactNode; description?: ReactNode; select?: CardSelect; href?: string | undefined; compact?: boolean; facts?: KeyValueItem[]; id?: string; live?: boolean; children?: ReactNode;
}) {
  const one = title !== undefined && (compact || description !== undefined || select !== undefined || href !== undefined);
  return (
    <section
      id={id}
      aria-label={label ?? title}
      aria-current={select?.selected ? "true" : undefined}
      className={cn("mt-6 min-w-0 first:mt-0", select?.selected ? "rounded-card border border-accent bg-selected ring-1 ring-accent" : "rounded-card border border-border bg-surface", facts && "flex flex-col", compact ? "p-4" : CARD_PAD)}
    >
      {one ? <CardHead title={title} href={href} select={select} description={description} badge={badge} action={action} compact={compact} /> : <TitleRow as="h2" title={title} count={count} badge={badge} action={action} live={live} />}
      {facts && <KeyValue columns={2} items={facts} className={cn(FACTS, compact && COMPACT_FACTS)} />}
      {facts && children ? <div className={compact ? "mt-2" : "mt-4"}>{children}</div> : children}
    </section>
  );
}

/** The last tile of a grid of Cards: a dashed button that adds one more. A 64px row in one column; in two it is as tall as its row. */
export function NewCard({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: (e: MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-new-card
      className={cn(
        "flex min-h-16 w-full min-w-0 items-center justify-center gap-2 rounded-card border border-dashed border-border-strong text-sm font-medium text-text-2",
        "enabled:hover:bg-surface-2 enabled:hover:text-text-1 motion-safe:transition-colors motion-safe:duration-press motion-safe:ease-out",
        FOCUS,
        DISABLED,
      )}
    >
      <Plus aria-hidden className="size-4 shrink-0" />
      {label}
    </button>
  );
}

/** A titled part inside a Card (an h3 in the sub-group type, SUB_TITLE), with an optional count and action. Not a region of its own. */
export function CardSection({ title, count, action, children }: { title: string; count?: number | undefined; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="mt-6 min-w-0 first:mt-0">
      <TitleRow as="h3" title={title} count={count} action={action} />
      {children}
    </div>
  );
}
