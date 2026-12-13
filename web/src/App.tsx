import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { type JSX, useEffect, useState } from "react";
import { API, type Overview, POLL_MS, WEB_REV, getJson } from "./api.js";
import { Button } from "./components/ui/button.js";
import { Tooltip } from "./components/ui/menu.js";
import { t } from "./i18n/index.js";
import { useShortcuts } from "./keys.js";
import { NavProvider, useLocationPath } from "./nav.js";
import { BASE, evalsRoute, redirectFor, routeFor } from "./pages.js";
import { HelpDialog, SearchDialog } from "./search.js";
import { Rail } from "./shell/rail.js";
import { ColumnSlot, pageLabel } from "./shell/sidebar.js";
import { ModeChip } from "./shell/mode-chip.js";
import { MoreMenu } from "./shell/more-menu.js";
import { startTheme } from "./theme.js";
import { ChatPage } from "./views/chat-page.js";
import { DataPage } from "./views/data.js";
import { EvalsPage, skillName } from "./views/evals.js";
import { HealthPage, ItemPage } from "./views/pages.js";
import { PluginsPage } from "./views/plugins.js";
import { SettingsPage } from "./views/settings.js";
import { RevisionBanner, StopAllAgents, UnpushedMerges, UpdateNote } from "./views/system-banner.js";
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
 * The app (design §9): the icon rail, the top bar (mode chip, update failed, Stop all agents, search, a More menu with
 * Refresh, Appearance and the running revision), the update toast, and the current page with its second column, if any.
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
    if (to === path && to !== location.pathname + location.search) {
      history.replaceState(null, "", to);
      setRevisits((n) => n + 1);
    }
    go(to, replace);
  };
  const [dialog, setDialog] = useState<"search" | "help" | null>(null);
  // Set while the first render is committed, so a page's second column is there in the first frame.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useShortcuts({ navigate, openSearch: () => setDialog("search"), openHelp: () => setDialog("help"), refresh: () => void client.invalidateQueries(), path });
  const route = routeFor(path);
  // An old page path (/app/queue) swaps itself for its new one in the address bar, keeping its query.
  const moved = redirectFor(path, location.search);
  useEffect(() => {
    if (moved) navigate(moved, true);
  }, [moved]);
  // A run's transcript (items/<id>/runs/<run>), under Tasks like an item page.
  const transcript = transcriptRoute(path);
  // An evals page (evals/<skill>) has no icon in the rail: Data, also hidden, is its current page, so none is marked.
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
      {/* A window-high shell: the content column scrolls, so the rail stays in view without sticky or fixed. */}
      <div className="flex h-dvh bg-bg font-sans text-text-1">
        <Rail current={current} needs={needs} onHelp={() => setDialog("help")} />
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
            <MoreMenu factory={overview.data?.factory} />
          </header>
          <RevisionBanner server={overview.data?.server_rev} web={WEB_REV} />
          <UnpushedMerges count={overview.data?.unpushed_merges} />
          <UpdateNote factory={overview.data?.factory} />
          <div className="relative flex flex-1">
            {/* The page draws its second column here (shell/sidebar.tsx), so the keyboard reaches it before the page. */}
            <div ref={setSlot} data-column-slot className="flex shrink-0" />
            <ColumnSlot value={slot}>
              {/* A page marked data-page-fill (Chat) fills the column's height, so its composer can sit at the bottom. Beside a
                  collapsed second column the page's title makes room for the column's toggle. */}
              <main className="w-full min-w-0 flex-1 p-4 max-w-page-wide has-[[data-page-width=read]]:max-w-page-read has-[[data-page-fill]]:flex has-[[data-page-fill]]:flex-col [[data-column-slot]:has([data-second-column=collapsed])+&>header]:pl-8">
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
            </ColumnSlot>
          </div>
        </div>
        {dialog === "search" && <SearchDialog navigate={navigate} onClose={() => setDialog(null)} />}
        {dialog === "help" && <HelpDialog onClose={() => setDialog(null)} />}
      </div>
    </NavProvider>
  );
}
