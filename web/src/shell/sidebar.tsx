import { createContext, type ReactNode, useContext, useId } from "react";
import { createPortal } from "react-dom";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { FOCUS } from "../components/ui/control.js";
import { CURRENT, useWide } from "../components/ui/parts.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import type { PageDef } from "../pages.js";
import { type SideColumn, SideToggle, useSideColumn } from "./side-column.js";

/** A page's name in the active locale: its menu name and its heading. */
export const pageLabel = (p: PageDef) => t(`page.${p.key}` as MessageKey);

/** One navigation row: 32px, the control radius; the rail's icons and the second column's tabs share it. */
export const LINK_ROW = `flex min-h-8 items-center rounded-control text-sm ${FOCUS}`;

/** Below this window width there is no second column: the page shows its own tab bar. */
const COLUMN_PX = 820;
/** From this width up the column starts open; below, it would leave the page little room, so it starts closed. */
const OPEN_PX = 1024;

/** The place App keeps for the second column, between the rail and the page; null where a page is drawn by itself. */
export const ColumnSlot = createContext<HTMLElement | null>(null);

/**
 * The second column's state for a page with tabs, or null where there is no room for one. One choice for every page, so
 * moving between Tasks and Settings moves nothing. With `collapsed`, or null, the page shows its own tab bar.
 */
export function useSecondColumn(): SideColumn | null {
  const slot = useContext(ColumnSlot);
  const wide = useWide(COLUMN_PX);
  const column = useSideColumn("sf.shell.column", useWide(OPEN_PX));
  return slot !== null && wide ? column : null;
}

/**
 * The second column (design 09-dashboard-shell): the open page's tabs as a list beside the rail, under its name and the
 * toggle, as the Chat page's recent chats are at the right. The page draws it, so a tab switches in place; a modified
 * click opens the tab's own address. Collapsed, only the toggle is left, beside the page's title, which makes room for it; its icon then stands on the page's left edge.
 */
export function SecondColumn<T extends string>({ column, page, tabs, value, onChange, hrefOf, children }: {
  column: SideColumn;
  /** The page's name. */
  page: string;
  tabs?: readonly { id: T; label: string }[];
  value?: T | null;
  onChange?: (id: T) => void;
  hrefOf?: (id: T) => string;
  /** Shown where the tab list would be, when there are no tabs. */
  children?: ReactNode;
}) {
  const slot = useContext(ColumnSlot);
  const id = useId();
  if (slot === null) return null;
  return createPortal(
    <nav
      aria-label={t("nav.column", { page })}
      data-second-column={column.collapsed ? "collapsed" : "open"}
      className={column.collapsed ? "absolute top-0 left-0 py-4 pl-2" : "w-60 border-r border-border p-4"}
    >
      {/* A short tab list stays in view; a page's own list (the Customize groups) is taller than check:responsive allows a
          sticky box (tall-fixed: 40% of the window), so it scrolls with the page. */}
      <div className={cn("flex flex-col gap-4", tabs !== undefined && "sticky top-16")}>
        <div className="flex h-8 items-center justify-between gap-2">
          {!column.collapsed && <p className="min-w-0 truncate px-2 text-sm font-semibold">{page}</p>}
          <SideToggle side="left" column={column} name={t("nav.column", { page })} title={t(column.collapsed ? "nav.columnShow" : "nav.columnHide", { page })} controls={id} />
        </div>
        {tabs === undefined ? <div id={id} hidden={column.collapsed}>{children}</div> : <ul id={id} hidden={column.collapsed} className="space-y-1">
          {tabs.map((x) => (
            <li key={x.id}>
              <Link
                href={hrefOf?.(x.id) ?? ""}
                aria-current={x.id === value ? "page" : undefined}
                onClick={(e) => {
                  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  onChange?.(x.id);
                }}
                className={cn(LINK_ROW, "px-2", x.id === value ? cn(CURRENT, "font-medium") : "hover:bg-surface-2")}
              >
                {x.label}
              </Link>
            </li>
          ))}
        </ul>}
      </div>
    </nav>,
    slot,
  );
}
