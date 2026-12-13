import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { type JSX, useEffect, useState } from "react";
import { API, type Overview, POLL_MS, WEB_REV, getJson } from "./api.js";
import { Brand } from "./components/ui/brand.js";
import { Button } from "./components/ui/button.js";
import { Tooltip } from "./components/ui/menu.js";
import { LG_PX, useWide } from "./components/ui/parts.js";
import { t } from "./i18n/index.js";
import { useShortcuts } from "./keys.js";
import { NavProvider, useLocationPath } from "./nav.js";
import { BASE, evalsRoute, pagesIn, redirectFor, routeFor } from "./pages.js";
import { HelpDialog, SearchDialog } from "./search.js";
import { SideToggle, useSideColumn } from "./shell/side-column.js";
import { ShortcutsLink, SideLinks, pageLabel } from "./shell/sidebar.js";
import { ModeChip } from "./shell/mode-chip.js";
import { MoreMenu } from "./shell/more-menu.js";
import { startTheme } from "./theme.js";
import { ChatPage } from "./views/chat-page.js";
import { DataPage } from "./views/data.js";
import { EvalsPage, skillName } from "./views/evals.js";
import { HealthPage, ItemPage } from "./views/pages.js";
import { PluginsPage } from "./views/plugins.js";
import { SettingsPage } from "./views/settings.js";
import { FactoryRevision, RevisionBanner, StopAllAgents, UnpushedMerges, UpdateNote } from "./views/system-banner.js";
import { TranscriptView, transcriptRoute } from "./views/transcript.js";
import { RulesPage } from "./views/rules.js";
import { ProposalsPage } from "./views/proposals.js";
import { CalendarPage } from "./views/calendar.js";
import { TasksPage } from "./views/tasks.js";

const VIEWS: Record<string, () => JSX.Element> = {
  tasks: TasksPage,
  calendar: CalendarPage,
  chat: ChatPage,
  health: HealthPage,
  rules: RulesPage,
  proposals: ProposalsPage,
  settings: SettingsPage,
  data: DataPage,
  plugins: PluginsPage,
};

/**
 * The app (design §9): sidebar (its footer: shortcuts and the running revision), top bar (mode chip, update failed, Stop all
 * agents, search, a More menu with Refresh and Appearance), the update toast and the current page.
 */
export function App() {
  const overview = useQuery({
    queryKey: [API.overview],
    queryFn: () => getJson<Overview>(API.overview),
    refetchInterval: POLL_MS,
    // Hidden tab: no polling (TanStack Query reads document.visibilityState).
    refetchIntervalInBackground: false,
  });
  const client = useQueryClient();
  // System listens for the system colour scheme; Settings' Appearance changes the choice (theme.ts chooseTheme).
  useEffect(() => startTheme(), []);
  const [path, go] = useLocationPath();
  // A page's tab switch rewrites the address in place (useUrlParam), so `path` can still hold the tab it left: a link
  // back to that tab (`g w` after Tasks was chosen) would set the same path and change nothing. Such a visit counts up,
  // and the count joins the page's key below, so the page starts again on the tab the address names.
  const [revisits, setRevisits] = useState(0);
  const navigate = (to: string, replace?: boolean) => {
    if (to === path && to !== location.pathname + location.search) setRevisits((n) => n + 1);
    go(to, replace);
  };
  const [dialog, setDialog] = useState<"search" | "help" | null>(null);
  // Below 1024px the sidebar is always icons, so there is nothing to collapse.
  const wide = useWide(LG_PX);
  const sidebar = useSideColumn("sf.shell.sidebar");
  useShortcuts({ navigate, toggleSidebar: () => wide && sidebar.toggle(), openSearch: () => setDialog("search"), openHelp: () => setDialog("help"), refresh: () => void client.invalidateQueries(), path });
  const route = routeFor(path);
  // An old page path (/app/queue) swaps itself for its new one in the address bar, keeping its query.
  const moved = redirectFor(path, location.search);
  useEffect(() => {
    if (moved) navigate(moved, true);
  }, [moved]);
  // A run's transcript (items/<id>/runs/<run>), under Tasks like an item page.
  const transcript = transcriptRoute(path);
  // An evals page (evals/<skill>) has no sidebar link: Data, also hidden, is its current page, so no link is marked.
  const evalsSkill = evalsRoute(path);
  const current = transcript ? routeFor(`${BASE}tasks`).page : evalsSkill ? routeFor(`${BASE}data`).page : route.page;
  const needs = overview.data?.needs_you;
  const View = VIEWS[route.page.path] ?? TasksPage;
  // A link to another tab of the open page (`g w` on Tasks goes to `?tab=work`) starts that page again, on its new tab.
  const tab = new URLSearchParams(path.split("?")[1] ?? "").get("tab");
  useEffect(() => {
    // The Needs you count leads the tab title, so a background tab shows it: "(4) Needs you · Gongbang".
    const count = needs ? `(${needs}) ` : "";
    document.title = `${count}${transcript ? t("app.runTranscript") : evalsSkill ? skillName(evalsSkill) : route.itemId ? t("app.workItem") : pageLabel(route.page)} · ${t("app.name")}`;
  }, [route.page, route.itemId, transcript, evalsSkill, needs]);

  return (
    <NavProvider value={navigate}>
      {/* A window-high shell: the content column scrolls, so the sidebar stays in view without sticky or fixed. */}
      <div className="flex h-dvh bg-bg font-sans text-text-1">
        {/* Scrolls by itself when it is taller than the window. */}
        <aside
          id="sidebar"
          aria-label={t("nav.sidebar")}
          data-collapsed={sidebar.collapsed || undefined}
          className="flex w-44 shrink-0 flex-col overflow-y-auto border-r border-border bg-(--sidebar) p-3 icon-side:w-14"
        >
          <div className="mb-4 flex items-center justify-between icon-side:flex-col icon-side:gap-3">
            <Brand />
            {wide && (
              <SideToggle
                side="left"
                column={sidebar}
                name={t("nav.sidebar")}
                title={t(sidebar.collapsed ? "nav.expand" : "nav.collapse")}
                controls="sidebar"
                shortcut="Meta+B"
                // As tall as the row of the mark, so the mark stays level with the top bar.
                className="-my-1"
              />
            )}
          </div>
          <SideLinks label={t("nav.tasks")} pages={pagesIn("tasks")} current={current} badges={{ tasks: needs }} />
          <div className="mt-3 border-t border-border pt-3">
            <SideLinks label={t("nav.system")} pages={pagesIn("system")} current={current} />
          </div>
          <div className="mt-auto pt-3">
            <div className="border-t border-border pt-3">
              <SideLinks label={t("nav.setup")} pages={pagesIn("bottom")} current={current} />
            </div>
            <div className="mt-1">
              <ShortcutsLink onOpen={() => setDialog("help")} />
            </div>
            <div className="mt-2">
              <FactoryRevision factory={overview.data?.factory} />
            </div>
          </div>
        </aside>
        {/* A word longer than its line breaks (overflow-wrap is inherited), so no page's text widens the column. */}
        <div data-scroll-root className="flex min-w-0 flex-1 flex-col overflow-y-auto wrap-break-word">
          {/* One row at every width, only what matters at a glance: the mode, a failed update, Stop all agents, Search and More.
              A `panel` pinned to the top of the scrolling column, so see-through panels show the page scrolling under it. */}
          <header className="panel sticky top-0 z-10 flex items-center gap-x-3 border-b border-border px-4 py-2 max-sm:gap-x-2">
            <ModeChip />
            <span className="ml-auto min-w-0 truncate text-sm text-text-2" aria-live="polite">
              {overview.isError ? t("topbar.updateFailed") : null}
            </span>
            <StopAllAgents />
            <Tooltip text={t("search.open")} shortcut="⌘K" placement="bottom" align="end" className="shrink-0">
              <Button variant="ghost" size="icon" aria-label={t("search.open")} aria-keyshortcuts="Meta+K" onClick={() => setDialog("search")}>
                <Search aria-hidden className="size-4" />
              </Button>
            </Tooltip>
            {/* Refresh is for the pages that do not poll (Data, Plugins); Appearance picks the theme in place, as Settings does. */}
            <MoreMenu />
          </header>
          <RevisionBanner server={overview.data?.server_rev} web={WEB_REV} />
          <UnpushedMerges count={overview.data?.unpushed_merges} />
          <UpdateNote factory={overview.data?.factory} />
          {/* A page marked data-page-fill (Chat) fills the column's height, so its composer can sit at the bottom. */}
          <main className="w-full min-w-0 p-4 max-w-page-wide has-[[data-page-width=read]]:max-w-page-read has-[[data-page-fill]]:flex has-[[data-page-fill]]:flex-1 has-[[data-page-fill]]:flex-col">
            {transcript ? (
              <TranscriptView key={`${transcript.itemId}/${transcript.runId}`} itemId={transcript.itemId} runId={transcript.runId} />
            ) : evalsSkill ? (
              <EvalsPage key={evalsSkill} skill={evalsSkill} />
            ) : route.itemId ? (
              <ItemPage key={route.itemId} id={route.itemId} />
            ) : moved ? null : (
              // An old path shows nothing while it swaps itself, so the new page starts with its own query.
              <View key={`${tab ?? ""}/${revisits}`} />
            )}
          </main>
        </div>
        {dialog === "search" && <SearchDialog navigate={navigate} onClose={() => setDialog(null)} />}
        {dialog === "help" && <HelpDialog onClose={() => setDialog(null)} />}
      </div>
    </NavProvider>
  );
}
