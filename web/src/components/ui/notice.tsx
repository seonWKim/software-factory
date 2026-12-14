import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { InToolbar } from "./button.js";
import { READ_WIDTH } from "./card.js";

// Message pieces: Notice, EmptyState, Kbd, PageHeader and PageToolbar. Colours come from the pill tokens; the badge is badge.tsx.

type NoticeTone = "info" | "ok" | "warn" | "bad";

const NOTICE_TONE: Record<NoticeTone, string> = {
  info: "bg-pill-info-bg text-pill-info-fg",
  ok: "bg-pill-ok-bg text-pill-ok-fg",
  warn: "bg-pill-warn-bg text-pill-warn-fg",
  bad: "bg-pill-bad-bg text-pill-bad-fg",
};

/** An inline message in a tone, with an optional bold title. `warn` and `bad` are announced at once (role alert), the others politely (status). */
export function Notice({ tone = "info", title, children }: { tone?: NoticeTone; title?: string; children: ReactNode }) {
  return (
    <div role={tone === "warn" || tone === "bad" ? "alert" : "status"} data-tone={tone} className={cn("rounded-control px-3 py-2 text-sm", NOTICE_TONE[tone])}>
      {title && <p className="font-semibold">{title}</p>}
      <div className="text-pretty">{children}</div>
    </div>
  );
}

/** EmptyState's box: dashed, centred. A list whose action must keep its place in the tree (Plugins' Import) draws it itself. */
export const EMPTY_BOX = "flex flex-col items-center rounded-box border border-dashed border-border-strong px-4 py-8 text-center";

/**
 * What a list shows when it has nothing, centred: a title and up to four optional parts round it, in this order: an
 * icon, the title, a description, an action (a button or link) and `chatExample`, words the owner can say in chat instead.
 */
export function EmptyState({ icon: Icon, title, description, action, chatExample }: { icon?: LucideIcon; title: ReactNode; description?: ReactNode; action?: ReactNode; chatExample?: string }) {
  return (
    <div data-empty className={EMPTY_BOX}>
      {Icon && <Icon aria-hidden className="mb-3 size-8 text-text-3" />}
      <p className="text-sm font-semibold text-pretty">{title}</p>
      {description && <p className={cn("mt-1 text-sm text-pretty text-text-2", READ_WIDTH)}>{description}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
      {chatExample !== undefined && <p className={cn("mt-4 text-xs text-pretty text-text-3", READ_WIDTH)}>{t("common.askChat", { example: chatExample })}</p>}
    </div>
  );
}

/**
 * A keyboard key, as in "press <Kbd>Esc</Kbd>". With `hint` (a control's shortcut beside its label, a "⋯" item's `p`)
 * the key is drawn by CSS from `data-key` and hidden from assistive tech, so the control's text (`textContent`, what a
 * script or an agent reads) stays its label; the control names the key with `aria-keyshortcuts`.
 */
export function Kbd({ children, hint }: { children?: ReactNode; hint?: string }) {
  const style = "inline-block min-w-5 rounded-control border border-border-strong bg-surface-2 px-1.5 py-0.5 text-center font-sans text-xs text-text-1";
  if (hint !== undefined) return <kbd aria-hidden data-key={hint} className={cn(style, "after:content-[attr(data-key)]")} />;
  return <kbd className={style}>{children}</kbd>;
}

/** The page's width (design-system/tokens.json `page`): `wide` (--page-wide) for lists and tables, `read` (--page-read) for forms and reading. */
type PageWidth = "wide" | "read";

/**
 * A page's title (the one h1) with an optional badge beside it (a count, such as "3 waiting"), an optional description
 * under it and optional actions at the end, the primary action last; the actions drop below the title when narrow.
 * `width` sets the page's width: `<main>` (App.tsx) reads `data-page-width` from it, so no page sets a max-w-* of its own.
 */
export function PageHeader({ title, badge, description, breadcrumb, actions, width = "wide" }: { title: ReactNode; badge?: ReactNode; description?: ReactNode; breadcrumb?: ReactNode; actions?: ReactNode; width?: PageWidth }) {
  return (
    <header data-page-width={width} className="mb-6 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-col gap-1">
        {breadcrumb}
        {badge ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h1 className="text-balance text-xl font-semibold">{title}</h1>
            {badge}
          </div>
        ) : (
          <h1 className="text-balance text-xl font-semibold">{title}</h1>
        )}
        {description && <p className={cn("text-sm text-pretty text-text-2", READ_WIDTH)}>{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/**
 * The page's controls, right under its PageHeader: `tabs` on the first row, then the search, view switch and filters
 * (`children`) on the second, wrapping when narrow. No page puts these between its content blocks. Every control in the
 * toolbar is one height (CONTROL_HEIGHT.md, 32px): a `sm` Button in it is drawn `md` (`InToolbar`), level with the
 * search Input, a Select and the SegmentedControl.
 */
export function PageToolbar({ tabs, children }: { tabs?: ReactNode; children?: ReactNode }) {
  return (
    <InToolbar.Provider value>
      <div data-page-toolbar className="mb-6 flex min-w-0 flex-col gap-3">
        {tabs}
        {children && <div data-toolbar className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>}
      </div>
    </InToolbar.Provider>
  );
}
