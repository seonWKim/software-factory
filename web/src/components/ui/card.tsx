import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { FOCUS } from "./control.js";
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
 * A titled block on a page: a region named by its `label`, else by its `title` (an h2). The count shows beside the
 * title; the badge, then the action, sit at the end of the title row. `live` announces a title that changes (the
 * calendar's period). `facts` are label and value pairs two to a row, above the body if there is one; they sit at the
 * card's foot, so in a grid of cards they stay level when one title takes two lines.
 */
export function Card({ title, label, count, badge, action, facts, id, live, children }: { title?: string; label?: string; count?: number | undefined; badge?: ReactNode; action?: ReactNode; facts?: KeyValueItem[]; id?: string; live?: boolean; children?: ReactNode }) {
  return (
    <section
      id={id}
      aria-label={label ?? title}
      className={cn("mt-6 min-w-0 rounded-card border border-border bg-surface first:mt-0", facts && "flex flex-col", CARD_PAD)}
    >
      <TitleRow as="h2" title={title} count={count} badge={badge} action={action} live={live} />
      {facts && <KeyValue columns={2} items={facts} className="mt-auto" />}
      {facts && children ? <div className="mt-4">{children}</div> : children}
    </section>
  );
}

/** The last tile of a grid of Cards: a dashed button that adds one more, as tall as the Cards on its row. */
export function NewCard({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-new-card
      className={cn(
        "flex min-h-24 w-full min-w-0 items-center justify-center gap-2 rounded-card border border-dashed border-border-strong text-sm font-medium text-text-2",
        "hover:bg-surface-2 hover:text-text-1 motion-safe:transition-colors motion-safe:duration-press motion-safe:ease-out",
        FOCUS,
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
