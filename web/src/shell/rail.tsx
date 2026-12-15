import { Keyboard } from "lucide-react";
import { BrandMark } from "../components/ui/brand.js";
import { Button } from "../components/ui/button.js";
import { Tooltip } from "../components/ui/menu.js";
import { CURRENT } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { goKey } from "../keys.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE, type PageDef, pagesIn } from "../pages.js";
import { LINK_ROW, pageLabel } from "./sidebar.js";

// The icon rail (design 09-dashboard-shell): 56px wide at every width, every page an icon with its name and keys in a
// tooltip beside it. Its right edge is a shadow, not a border, so the icons sit on the rail's true centre line.

const ICON = "size-4.5 shrink-0";
const SQUARE = "size-8 justify-center";
/** The open page's bar on the rail's left edge: in a light theme the tint alone is faint on the rail's colour. */
const BAR = "before:absolute before:inset-y-1.5 before:-left-3 before:w-0.5 before:rounded-r-pill before:bg-nav-active";

/** One group of page icons; `label` is its accessible name. */
function RailLinks({ label, pages, current, badges = {} }: { label: string; pages: readonly PageDef[]; current: PageDef; badges?: Readonly<Record<string, number | undefined>> }) {
  return (
    <nav aria-label={label}>
      <ul className="flex flex-col gap-1">
        {pages.map((p) => {
          const href = BASE + p.path;
          const keys = goKey(href);
          const count = badges[p.path];
          return (
            <li key={p.path} className="flex">
              <Tooltip text={pageLabel(p)} {...(keys && { shortcut: keys })} placement="beside" align="center">
                <Link href={href} aria-current={p === current ? "page" : undefined} className={cn(LINK_ROW, SQUARE, "relative", p === current ? cn(CURRENT, BAR) : "text-text-2 hover:bg-surface-2 hover:text-text-1")}>
                  <p.icon aria-hidden className={ICON} />
                  <span className="sr-only">{pageLabel(p)}</span>
                  {!!count && (
                    <>
                      {/* The rail's own colour round the dot cuts it out of the icon. */}
                      <span aria-hidden data-count-dot className="absolute top-1 right-1 size-2 rounded-pill bg-pill-bad-fg ring-2 ring-(--sidebar)" />
                      <span role="img" aria-label={t("nav.needYou", { count })} className="sr-only">{count}</span>
                    </>
                  )}
                </Link>
              </Tooltip>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

const Divider = () => <div className="my-3 h-px w-8 shrink-0 bg-border" />;

/** The rail: the mark level with the top bar, the pages in PAGES order in three groups, Shortcuts at the foot. */
export function Rail({ current, needs, onHelp }: { current: PageDef; needs: number | undefined; onHelp: () => void }) {
  return (
    // Over the page, so a tooltip shows on it. A scroller clips what sticks out of it, so in a window too short for the
    // icons (under 27rem) the scroller is as wide as rail plus tooltip: the empty part lets the pointer through to the page.
    <div className="relative z-20 flex w-14 shrink-0">
      <div data-rail-scroll className="flex w-14 flex-col [@media(height<27rem)]:w-72 [@media(height<27rem)]:overflow-y-auto [@media(height<27rem)]:pointer-events-none [@media(height<27rem)]:*:pointer-events-auto">
        <aside
          id="sidebar"
          aria-label={t("nav.sidebar")}
          className="flex min-h-full w-14 shrink-0 flex-col items-center bg-(--sidebar) pb-3 shadow-[inset_-1px_0_0_var(--border)]"
        >
          <div className="mb-4 box-content flex h-12 shrink-0 items-center border-b border-transparent">
            <BrandMark className="size-6" />
          </div>
          <RailLinks label={t("nav.tasks")} pages={pagesIn("tasks")} current={current} badges={{ tasks: needs }} />
          <Divider />
          <RailLinks label={t("nav.system")} pages={pagesIn("system")} current={current} />
          <div className="mt-auto flex flex-col items-center">
            <Divider />
            <RailLinks label={t("nav.setup")} pages={pagesIn("bottom")} current={current} />
            {/* Opens the shortcut list (HelpDialog), as `?` does. */}
            <Tooltip text={t("keys.footerLink")} shortcut="?" placement="beside" align="center" className="mt-1">
              <Button variant="ghost" size="icon" aria-label={t("keys.footerLink")} aria-haspopup="dialog" aria-keyshortcuts="?" onClick={onHelp} className="text-text-2!">
                <Keyboard aria-hidden className={ICON} />
              </Button>
            </Tooltip>
          </div>
        </aside>
      </div>
    </div>
  );
}
