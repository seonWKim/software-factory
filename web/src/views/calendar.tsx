import { ChevronLeft, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { type ReactNode, useContext, useCallback, useMemo, useRef, useState } from "react";
import { API, type CalendarDay, type CalendarEvent, type CalendarEvents, type CalendarSync, type CalendarView, RECONNECT_ERROR, type Session, postCalendarSync, useApi, useCalendarEvents } from "../api.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Notice, PageHeader, PageToolbar } from "../components/ui/notice.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { Clamp } from "../components/ui/clamp.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { CARD_TITLE, Card } from "../components/ui/card.js";
import { SegmentedControl } from "../components/ui/segmented-control.js";
import { t } from "../i18n/index.js";
import { readStoredChoice, useStoredChoice, writeStoredChoice } from "../lib/stored-choice.js";
import { useUrlParam } from "../lib/url-param.js";
import { NewScheduleDialog, SchedulesTab } from "./schedules.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { calendarLabel, useReconnect } from "./calendar-connect.js";
import { CalendarActionsContext, CalendarNamesContext } from "./calendar-event.js";
import { EventDialog, type EventDialogTarget } from "./calendar-event-dialog.js";
import { MonthGrid, WeekDays } from "./calendar-grid.js";

// The Calendar page (design 09-dashboard-tasks-calendar): the stored calendar events of one week or one month,
// from GET /api/v1/calendar/events with the first and last day shown. One toolbar row holds the Week / Month
// switch, Previous / Today / Next (icon buttons round Today), the period ("Nov 23 – 29, 2026", the page's one h2) and a
// quiet Sync icon button at the end. The Card holds the week or month grid (calendar-grid.tsx) with no title of its own.
// Previous and next move by one week or month; Today returns to the period holding today in the browser's time zone.
// The month shows its whole weeks, the days outside it faint (read with them). Each event has a colour chosen from its source's name and names its source only when several calendars are
// connected. A day the last syncs did not cover is shaded, never drawn empty, and one note above the grid names those
// days; an empty synced day shows no text. A source whose last sync failed says why in plain words, with its last sync time
// and a Reconnect button (calendar-connect.tsx), and its stored events stay listed. A connected calendar that has not synced yet is named with "Not synced yet". The read
// lists the calendars the live `calendar` setting connects, as Settings → Integrations does; with none connected the
// grid still shows the owner's own events, no day shaded, under an info note that links to the Integrations tab of
// Settings. New event (the toolbar's last button, primary) and a click on a day's empty area open the shared dialog
// (calendar-event-dialog.tsx); a local event's details offer Edit and Delete (calendar-event.tsx) through
// CalendarActionsContext, so no props reach the grids. With the Agent filter the primary button is New schedule instead,
// the Schedules tab's Dialog (NewScheduleDialog) starting at Asks an agent; the grid rereads once it closes.
// A second SegmentedControl, All / Human / Agent (All on a first visit), filters the entries shown, in the page only: Human hides
// the agent entries (a schedule's runs and next slot), Agent hides the owner's and the calendars' events. Whatever the
// filter, a day's agent entries are one "N agent runs" line after the owner's events (calendar-grid.tsx).
// Sync (shown once a calendar is connected) and the note's "Sync these days" post one request to sync every calendar
// for the days shown (POST /api/v1/calendar/sync); both show "Syncing…", disabled, until the request is done (the
// read's `sync_pending`), and a second press sends nothing.

const VIEWS = [
  { id: "week", label: t("calendarPage.week") },
  { id: "month", label: t("calendarPage.month") },
] as const;
type View = (typeof VIEWS)[number]["id"];

const FILTERS = [
  { id: "all", label: t("calendarPage.filterAll") },
  { id: "human", label: t("calendarPage.filterHuman") },
  { id: "agent", label: t("calendarPage.filterAgent") },
] as const;
type Filter = (typeof FILTERS)[number]["id"];

/** The days with only the entries `filter` shows: Human hides agent entries, Agent hides human events. View only. */
function filtered(days: readonly CalendarDay[], filter: Filter): readonly CalendarDay[] {
  if (filter === "all") return days;
  return days.map((d) => ({ ...d, events: d.events.filter((e) => (e.kind === "agent") === (filter === "agent")) }));
}

const CONNECT_PATH = `${BASE}settings?tab=integrations#calendar`;

const pad = (n: number) => String(n).padStart(2, "0");
/** A local date as `YYYY-MM-DD`. */
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const monday = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));
const monthName = (d: Date, month: "short" | "long") => d.toLocaleDateString(undefined, { month });

/** The first and last day of `view` around `focus`: its Monday-to-Sunday week, or its month. */
function period(view: View, focus: Date): { from: Date; to: Date } {
  if (view === "week") return { from: monday(focus), to: addDays(monday(focus), 6) };
  return { from: new Date(focus.getFullYear(), focus.getMonth(), 1), to: new Date(focus.getFullYear(), focus.getMonth() + 1, 0) };
}

/** The days on screen: the week, or the month's whole weeks (Monday before its first day to Sunday after its last). */
function shownDays(view: View, p: { from: Date; to: Date }): { from: Date; to: Date } {
  return view === "week" ? p : { from: monday(p.from), to: addDays(monday(p.to), 6) };
}

/** `focus` moved by one period: a week, or a month (to its first day, so no month is skipped). */
function step(view: View, focus: Date, by: 1 | -1): Date {
  return view === "week" ? addDays(focus, 7 * by) : new Date(focus.getFullYear(), focus.getMonth() + by, 1);
}

/** The period's name: "Nov 9 – 15, 2026" for a week (months and years named where they differ), "November 2026" for a month. */
function heading(view: View, { from, to }: { from: Date; to: Date }): string {
  if (view === "month") return from.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const [fromMonth, toMonth] = [monthName(from, "short"), monthName(to, "short")];
  if (from.getFullYear() !== to.getFullYear()) {
    return t("calendarPage.weekTwoYears", { fromMonth, from: from.getDate(), fromYear: from.getFullYear(), toMonth, to: to.getDate(), toYear: to.getFullYear() });
  }
  if (from.getMonth() !== to.getMonth()) return t("calendarPage.weekSameYear", { fromMonth, from: from.getDate(), toMonth, to: to.getDate(), year: from.getFullYear() });
  return t("calendarPage.weekSameMonth", { month: fromMonth, from: from.getDate(), to: to.getDate(), year: from.getFullYear() });
}


/** The sources whose last sync failed, one warning for all: their events shown are the last stored ones. */
function StaleCalendars({ calendar }: { calendar: readonly CalendarSync[] }) {
  const failed = calendar.filter((c) => c.failed);
  if (failed.length === 0) return null;
  return (
    <Notice tone="warn">
      <div className="space-y-3">
        {failed.map((c) => <StaleCalendar key={c.source} calendar={c} />)}
      </div>
    </Notice>
  );
}

/** One failed source: that it failed and why in plain words, what the page still shows, how a sign-in goes, and Reconnect at the end. */
function StaleCalendar({ calendar: c }: { calendar: CalendarSync }) {
  const { button, note, label } = useReconnect(c.source, { banner: true });
  const when = c.synced_at === null ? t("calendarPage.neverSynced") : t("calendarPage.lastSynced", { at: new Date(c.synced_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) });
  return (
    <div data-calendar-stale={c.source} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 grow basis-64 space-y-1">
        <p className="font-semibold">{t("calendarPage.syncFailed")}</p>
        {c.error === RECONNECT_ERROR ? <p>{t("calendarPage.signInExpired", { name: label })}</p> : c.error && <Clamp data-raw>{t("calendarPage.syncError", { error: c.error })}</Clamp>}
        <p data-raw className="text-xs text-pretty wrap-anywhere">{t("calendarPage.stale", { name: label, when })}</p>
        {note}
      </div>
      {button}
    </div>
  );
}

/** The connected sources with no sync yet (none failed either): their days are unknown until the first sync. */
function UnsyncedCalendars({ unsynced, s }: { unsynced: readonly CalendarSync[]; s: SyncDays }) {
  const nameOf = useContext(CalendarNamesContext);
  if (unsynced.length === 0) return null;
  return (
    <Notice tone="info" title={t("calendarPage.unsyncedTitle")}>
      <div className="space-y-3">
        {unsynced.map((c) => (
          <p key={c.source} data-calendar-unsynced={c.source} className="text-pretty break-words">
            {t("calendarPage.unsyncedLine", { label: nameOf(c.source) })}
          </p>
        ))}
        <SyncButton s={s} label={t("calendarPage.syncNow")} />
      </div>
    </Notice>
  );
}

/** The unsynced days as short dates, a run of days as one range: "Nov 2 – 8, Nov 10". */
function unsyncedDays(days: readonly CalendarDay[]): string {
  const short = (date: string) => {
    const [y, m, d] = date.split("-").map(Number) as [number, number, number];
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
  const runs: string[][] = [];
  let prev = "";
  for (const { date, synced } of days) {
    if (synced) { prev = ""; continue; }
    const last = runs.at(-1);
    if (last && prev !== "") last[1] = date;
    else runs.push([date, date]);
    prev = date;
  }
  return runs.map(([a, b]) => (a === b ? short(a!) : t("calendarPage.dayRange", { from: short(a!), to: short(b!) }))).join(", ");
}

/** The days on screen synced on request: the POST, then the read's `sync_pending` until the controller ran it. */
function useSyncDays(from: string, to: string, v: CalendarEvents | undefined, reread: () => unknown) {
  const token = useApi<Session>(API.session, false).data?.csrf_token;
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set at once on a press, so a second press before the next render sends nothing.
  const sending = useRef(false);
  const busy = posting || (v?.from === from && v.to === to && v.sync_pending);
  const sync = async () => {
    if (sending.current || busy || !token) return;
    sending.current = true;
    setPosting(true);
    setError(null);
    try {
      const r = await postCalendarSync(token, from, to);
      if (!r.ok) setError(r.error);
      await reread();
    } finally {
      sending.current = false;
      setPosting(false);
    }
  };
  return { busy, error, sync, ready: token !== undefined };
}

type SyncDays = ReturnType<typeof useSyncDays>;

/** A Sync button: its label, else "Syncing…" and disabled while the sync is pending. */
function SyncButton({ s, label }: { s: SyncDays; label: string }) {
  return (
    <Button disabled={s.busy || !s.ready} aria-busy={s.busy} onClick={() => void s.sync()}>
      {s.busy ? t("calendarPage.syncing") : label}
    </Button>
  );
}

/** The toolbar's quiet Sync: a ghost icon button named "Sync", else "Syncing…" with a turning icon, disabled while the sync is pending. */
function SyncIconButton({ s }: { s: SyncDays }) {
  const name = s.busy ? t("calendarPage.syncing") : t("calendarPage.sync");
  return (
    <Button variant="ghost" size="icon" aria-label={name} title={name} disabled={s.busy || !s.ready} aria-busy={s.busy} onClick={() => void s.sync()} className="text-text-2">
      <RefreshCw aria-hidden className={cn("size-4", s.busy && "motion-safe:animate-spin")} />
    </Button>
  );
}

function Events({ v, view, label, month, s, filter }: { v: CalendarEvents; view: View; label: string; month: string; s: SyncDays; filter: Filter }) {
  const none = v.calendar.length === 0;
  // With no calendar connected there is nothing to sync, so no day is unknown: the grid shows the local events.
  const days = filtered(none ? v.days.map((d) => ({ ...d, synced: true })) : v.days, filter);
  const unsynced = v.calendar.filter((c) => c.synced_at === null && !c.failed);
  const today = iso(new Date());
  const showSource = v.calendar.length > 1;
  return (
    <div className="space-y-3">
      {none && (
        <Notice tone="info" title={t("calendarPage.emptyNone")}>
          <Link href={CONNECT_PATH} className={cn(LINK_CLASS, "text-sm")}>{t("calendarPage.connect")}</Link>
        </Notice>
      )}
      <StaleCalendars calendar={v.calendar} />
      <UnsyncedCalendars unsynced={unsynced} s={s} />
      {s.error !== null && <Notice tone="bad">{s.error}</Notice>}
      {unsynced.length === 0 && days.some((d) => !d.synced) && (
        <Notice tone="info">
          <div data-not-synced-note className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 text-pretty">{t("calendarPage.notSyncedDays", { days: unsyncedDays(days) })}</p>
            <SyncButton s={s} label={t("calendarPage.syncDays")} />
          </div>
        </Notice>
      )}
      {view === "week" ? <WeekDays label={label} days={days} today={today} showSource={showSource} /> : <MonthGrid key={month} label={label} days={days} today={today} showSource={showSource} month={month} />}
    </div>
  );
}

const TABS = [
  { id: "calendar", label: t("calendarTabs.calendar") },
  { id: "schedules", label: t("calendarTabs.schedules") },
] as const;
type Tab = (typeof TABS)[number]["id"];

const TAB_KEY = "sf.calendar.tab";
const VIEW_KEY = "sf.calendar.view";
const FILTER_KEY = "sf.calendar.filter";

/**
 * The Calendar page: a Calendar | Schedules switch starts the toolbar row; the tab is `?tab=schedules` in the URL.
 * The URL wins; with no tab in it the page opens on the tab last chosen in this browser, Calendar on a first visit.
 * Week | Month and All | Human | Agent come back the same way (local storage); the period always opens on today.
 */
export function CalendarPage() {
  const [param, setParam] = useUrlParam("tab", (v) => v === "schedules");
  const [tab, setTab] = useState<Tab>(() => param === "schedules" ? "schedules" : readStoredChoice(TAB_KEY, TABS.map((x) => x.id), "calendar"));
  const choose = (id: Tab) => {
    setTab(id);
    setParam(id === "schedules" ? id : null);
    writeStoredChoice(TAB_KEY, id);
  };
  const switcher = <SegmentedControl label={t("calendarTabs.label")} options={TABS} value={tab} onChange={choose} />;
  return (
    <div className="relative">
      <PageHeader title={t("page.calendar")} description={t("calendar.pageDescription")} />
      {tab === "schedules" ? <SchedulesTab switcher={switcher} /> : <CalendarTab switcher={switcher} />}
    </div>
  );
}

function CalendarTab({ switcher }: { switcher: ReactNode }) {
  const [view, setView] = useStoredChoice<View>(VIEW_KEY, VIEWS.map((x) => x.id), "week");
  const [filter, setFilter] = useStoredChoice<Filter>(FILTER_KEY, FILTERS.map((x) => x.id), "all");
  const [focus, setFocus] = useState(() => new Date());
  const label = heading(view, period(view, focus));
  const shown = shownDays(view, period(view, focus));
  const q = useCalendarEvents(iso(shown.from), iso(shown.to));
  const v = q.data;
  const s = useSyncDays(iso(shown.from), iso(shown.to), v, q.refetch);
  const [dialog, setDialog] = useState<EventDialogTarget | null>(null);
  // The Agent filter's primary action: New schedule, starting at Asks an agent (an agent entry is a schedule's run, never an event).
  const [newSchedule, setNewSchedule] = useState(false);
  const newButton = useRef<HTMLButtonElement>(null);
  const refetch = q.refetch;
  const calendarView = useApi<CalendarView>(API.calendar).data;
  const names = useCallback((source: string) => calendarLabel(calendarView, source), [calendarView]);
  const actions = useMemo(() => ({ newOn: (date: string) => setDialog({ kind: "new", date }), edit: (event: CalendarEvent) => setDialog({ kind: "edit", event }), refetch }), [refetch]);
  return (
    <CalendarActionsContext.Provider value={actions}>
    <CalendarNamesContext.Provider value={names}>
    <PageToolbar>
      {switcher}
      {/* One row (09-dashboard-tasks-calendar): the view switch, Previous / Today / Next, the period, then a quiet Sync at the end.
          Its basis is its one-line width (flex-auto, not flex-1: a 0% basis), so a narrow window wraps it under the tab switch
          and it wraps inside the full width, instead of squeezing beside the switch with its segments past the edge. */}
      <div data-calendar-toolbar className="flex min-w-0 flex-auto flex-wrap items-center gap-x-3 gap-y-2">
        <SegmentedControl label={t("calendarPage.view")} options={VIEWS} value={view} onChange={setView} />
        <SegmentedControl label={t("calendarPage.filter")} options={FILTERS} value={filter} onChange={setFilter} />
        <ButtonRow role="group" aria-label={t("calendarPage.period")} className="gap-1">
          <Button size="icon" aria-label={t(view === "week" ? "calendarPage.previousWeek" : "calendarPage.previousMonth")} title={t(view === "week" ? "calendarPage.previousWeek" : "calendarPage.previousMonth")} onClick={() => setFocus(step(view, focus, -1))}>
            <ChevronLeft aria-hidden className="size-4" />
          </Button>
          <Button onClick={() => setFocus(new Date())}>{t("calendarPage.today")}</Button>
          <Button size="icon" aria-label={t(view === "week" ? "calendarPage.nextWeek" : "calendarPage.nextMonth")} title={t(view === "week" ? "calendarPage.nextWeek" : "calendarPage.nextMonth")} onClick={() => setFocus(step(view, focus, 1))}>
            <ChevronRight aria-hidden className="size-4" />
          </Button>
        </ButtonRow>
        {/* The period ("Nov 23 – 29, 2026"), the page's one h2, announced when it changes. */}
        <h2 aria-live="polite" className={cn(CARD_TITLE, "min-w-0 tabular-nums")}>{label}</h2>
        <span className="ml-auto flex items-center gap-1">
          {v !== undefined && v.calendar.length > 0 && <SyncIconButton s={s} />}
          {filter === "agent" ? (
            <Button ref={newButton} variant="primary" data-capture-open="new-agent-schedule" onClick={() => setNewSchedule(true)}>
              <Plus aria-hidden className="size-4" />
              {t("calendarPage.newJob")}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => setDialog({ kind: "new", date: iso(new Date()) })}>
              <Plus aria-hidden className="size-4" />
              {t("calendarPage.newEvent")}
            </Button>
          )}
        </span>
      </div>
    </PageToolbar>
    {filter === "agent" && <p className="text-sm text-muted-foreground">{t("calendarPage.factoryHint")}</p>}
    {/* The week or month, named by the period for assistive tech; the toolbar holds its visible title. */}
    <Card label={label}>
      {q.isError ? <ErrorNote error={q.error} /> : !v ? <Loading rows={3} label="loading.calendar" onRetry={() => void q.refetch()} /> : <Events v={v} view={view} label={label} month={iso(focus).slice(0, 7)} s={s} filter={filter} />}
    </Card>
    {newSchedule && <NewScheduleDialog action="agent" returnFocusTo={newButton} onClose={() => { setNewSchedule(false); void refetch(); }} />}
    {dialog !== null && v !== undefined && <EventDialog target={dialog} zone={v.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} onClose={() => setDialog(null)} onSaved={refetch} />}
    </CalendarNamesContext.Provider>
    </CalendarActionsContext.Provider>
  );
}
