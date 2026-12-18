import { Bot } from "lucide-react";
import { type MouseEvent, type ReactNode, useContext, useRef, useState } from "react";
import type { CalendarDay, CalendarEvent } from "../api.js";
import { Badge } from "../components/ui/badge.js";
import { SUB_TITLE } from "../components/ui/card.js";
import { FILL_2, INSET_ROW, ROW_HOVER, ROW_OPEN, useWide } from "../components/ui/parts.js";
import { CHIP_TITLE, ChipButton, Popover } from "../components/ui/popover.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { CalendarActionsContext, CalendarNamesContext, EventButton, colourOf, titleOf } from "./calendar-event.js";
import { dayLabel } from "./tasks/groups.js";

// The Calendar page's week and month (design 09-dashboard-tasks-calendar): plain grids inside the page's one Card,
// split by 1px `border` lines, with no box of their own and no card inside the card, drawn like macOS Calendar.
// Each event is a chip that opens its whole details (calendar-event.tsx). An all-day event is a filled pill
// in its calendar's colour; a timed one is a dot in that colour, its time in muted text, then its title. The owner's events
// come first; a day's agent entries (a schedule's runs and next slots) are one line after them, "N agent runs", which
// opens to list them, so a busy factory never hides the owner's day.

/** The rows a month cell has room for: events, "+N more" and "N agent runs" together. */
const MONTH_SLOTS = 3;

/** How many of a month cell's `n` events fit in `slots` rows, and how many "+N more" names: every cell is the same height. */
function monthFit(n: number, slots: number): { shown: number; more: number } {
  return n <= slots ? { shown: n, more: 0 } : { shown: slots - 1, more: n - (slots - 1) };
}

/** A synced day's entries: the owner's and the calendars' events, then the agent entries its one fold line lists. */
function entriesOf(day: CalendarDay): { own: CalendarEvent[]; runs: CalendarEvent[] } {
  const events = day.synced ? day.events : [];
  return { own: events.filter((e) => e.kind !== "agent"), runs: events.filter((e) => e.kind === "agent") };
}

const runsLabel = (n: number) => t(n === 1 ? "calendarPage.factoryJob" : "calendarPage.factoryJobs", { n });

/**
 * A day's click handler: a press on its empty area (not on an event, a button or a link, and not inside a panel opened
 * from it, which React still bubbles here) opens the New event dialog for that day. Undefined without the page's actions.
 */
function useDayClick(date: string): ((e: MouseEvent<HTMLElement>) => void) | undefined {
  const actions = useContext(CalendarActionsContext);
  if (actions === null) return undefined;
  return (e) => {
    const target = e.target as Element;
    if (e.currentTarget.contains(target) && !target.closest("button, a")) actions.newOn(date);
  };
}

/** The shading of a day the last syncs did not cover. */
const SHADED = FILL_2;

const parse = (date: string) => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
};
const weekday = (date: string) => parse(date).toLocaleDateString(undefined, { weekday: "short" });
const weekend = (date: string) => [0, 6].includes(parse(date).getDay());

interface GridProps {
  label: string;
  days: readonly CalendarDay[];
  today: string;
  showSource: boolean;
}

/**
 * A day's number: 24px, centred; today's on a filled circle in the ink colour (neutral, never accent, `data-today`),
 * as macOS Calendar marks it. A weekend day's is muted (`text-2`), a day outside the month's faint (`text-3`).
 */
function DayNumber({ date, today, outside = false }: { date: string; today: string; outside?: boolean }) {
  const isToday = date === today;
  return (
    <span
      aria-hidden
      {...(isToday ? { "data-today": "" } : {})}
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-pill text-sm font-semibold tabular-nums",
        isToday ? "bg-text-1 text-bg" : outside ? "text-text-3" : weekend(date) ? "text-text-2" : "text-text-1",
      )}
    >
      {Number(date.slice(8))}
    </span>
  );
}

/** The agent entries' colour, their line's icon and their dot in the compact month: the Badge's info tone. */
const AGENT_TONE = "text-pill-info-fg";

/**
 * An agent entry (a schedule's run or next slot) as a row of its day's agent list: the time, the title (2 lines at
 * most) and, on the next slot, the "Next run" Badge. It opens the same details as any chip, with no Edit and no Delete.
 */
function AgentChip({ event, showSource }: { event: CalendarEvent; showSource: boolean }) {
  return (
    <EventButton event={event} showSource={showSource} className={cn(ROW_OPEN, "items-start gap-2 px-1.5 py-1 text-xs")}>
      <span className="shrink-0 text-text-2 tabular-nums">{event.time}</span>
      <span data-raw className={cn(CHIP_TITLE, "min-w-0 flex-1 font-medium text-text-1")}>{titleOf(event)}</span>
      {event.next === true && <Badge level="info">{t("calendarPage.nextRun")}</Badge>}
    </EventButton>
  );
}

/**
 * One event as a chip that opens its details. All day: a filled pill in its calendar's colour (`text-surface` on it
 * reads in both themes). Timed: a dot in that colour, the time in muted text, then the title. `wrap` (Week, a day's
 * list) cuts the title at 2 lines under the time; else (Month) it is one line cut with an ellipsis.
 */
function EventChip({ event, showSource, wrap = false }: { event: CalendarEvent; showSource: boolean; wrap?: boolean }) {
  const nameOf = useContext(CalendarNamesContext);
  if (event.kind === "agent") return <AgentChip event={event} showSource={showSource} />;
  const colour = colourOf(event.source);
  const source = showSource ? <span> · {nameOf(event.source)}</span> : null;
  if (event.all_day) {
    return (
      <EventButton event={event} showSource={showSource} className={cn(INSET_ROW, "items-center px-1.5 text-xs font-medium text-surface hover:brightness-95 aria-expanded:brightness-90", wrap && "py-1", colour)}>
        <span className={cn("min-w-0", wrap ? CHIP_TITLE : "truncate")}>
          <span data-raw>{titleOf(event)}</span>
          {wrap && source}
        </span>
      </EventButton>
    );
  }
  return (
    <EventButton event={event} showSource={showSource} className={cn(ROW_OPEN, "gap-1.5 px-1.5 text-xs", wrap ? "items-start py-1" : "items-center")}>
      <span aria-hidden data-colour className={cn("size-1.5 shrink-0 rounded-pill", wrap && "mt-1", colour)} />
      {wrap ? (
        <span className="min-w-0 flex-1">
          <span className="block truncate text-text-2">
            <span className="tabular-nums">{event.time}</span>
            {source}
          </span>
          <span data-raw className={cn(CHIP_TITLE, "font-medium text-text-1")}>{titleOf(event)}</span>
        </span>
      ) : (
        <>
          {/* A narrow cell (below lg) keeps its room for the title; the time is in the chip's name and its details. */}
          <span className="shrink-0 text-text-2 tabular-nums max-lg:sr-only">{event.time}</span>
          <span data-raw className="min-w-0 flex-1 truncate text-text-1">{titleOf(event)}</span>
        </>
      )}
    </EventButton>
  );
}

/** A day's events as a list of chips, 2px apart; `children` are its last rows ("+N more", "N agent runs"), each an `li`. */
function EventList({ events, label, showSource, wrap, className, children }: { events: readonly CalendarEvent[]; label: string; showSource: boolean; wrap?: boolean; className?: string; children?: ReactNode }) {
  return (
    <ul aria-label={label} className={cn("min-w-0 space-y-0.5", className)}>
      {events.map((e) => (
        <li key={`${e.source}:${e.id}`} className="min-w-0">
          <EventChip event={e} showSource={showSource} wrap={wrap === true} />
        </li>
      ))}
      {children}
    </ul>
  );
}

/** A line of a day's list that opens more of the day in a Popover titled `title`, each entry there opening its details over it. */
function FoldRow({ events, name, title, showSource, children, ...data }: { events: readonly CalendarEvent[]; name: string; title: string; showSource: boolean; children: ReactNode } & { [key: `data-${string}`]: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <li className="min-w-0">
      <ChipButton ref={ref} open={open} {...data} aria-label={name} onClick={() => setOpen((o) => !o)} className={cn(ROW_OPEN, "items-center gap-1.5 px-1.5 text-xs font-medium text-text-2 hover:text-text-1 aria-expanded:text-text-1")}>
        {children}
      </ChipButton>
      {open && (
        <Popover anchor={ref} title={title} onClose={() => setOpen(false)}>
          <EventList events={events} label={title} showSource={showSource} wrap />
        </Popover>
      )}
    </li>
  );
}

/** A day's scheduled entries as its one last line, "N factory jobs", which opens to list them; nothing for a day with none. `narrow` (a Month cell) says "N jobs" below 1024px, where "N factory jobs" would be cut. */
function AgentRuns({ date, runs, showSource, narrow = false }: { date: string; runs: readonly CalendarEvent[]; showSource: boolean; narrow?: boolean }) {
  if (runs.length === 0) return null;
  const label = runsLabel(runs.length);
  const name = t("calendarPage.factoryJobsOn", { day: longDay(date) });
  return (
    <FoldRow events={runs} name={name} title={name} showSource={showSource} data-agent-runs={date}>
      <Bot aria-hidden className={cn("size-3.5 shrink-0", AGENT_TONE)} />
      <span className={cn("min-w-0 truncate tabular-nums", narrow && "max-lg:hidden")}>{label}</span>
      {narrow && <span className="truncate tabular-nums lg:hidden">{t(runs.length === 1 ? "calendarPage.job" : "calendarPage.jobs", { n: runs.length })}</span>}
    </FoldRow>
  );
}

/** A day's whole name, a panel's title: "Friday, November 20". */
const longDay = (date: string) => parse(date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

/** One day of the Week: its heading and events; a click on its empty area opens New event for it. */
function WeekDay({ d, today, showSource }: { d: CalendarDay; today: string; showSource: boolean }) {
  const onClick = useDayClick(d.date);
  const { own, runs } = entriesOf(d);
  return (
    <li
      data-day={d.date}
      {...(d.synced ? {} : { "data-not-synced": "" })}
      {...(onClick ? { onClick } : {})}
      className={cn("grid min-w-0 grid-cols-[2.5rem_minmax(0,1fr)] items-start gap-x-3 px-2 py-2 xl:flex xl:min-h-48 xl:flex-col xl:gap-2 xl:px-1.5", !d.synced && SHADED)}
    >
      <h3 className={cn(SUB_TITLE, "flex flex-col items-center gap-0.5 xl:flex-row xl:gap-1.5 xl:px-1.5")}>
        <span className="sr-only">{dayLabel(d.date)}</span>
        <span aria-hidden className={cn(weekend(d.date) && "text-text-3")}>{weekday(d.date)}</span>
        <DayNumber date={d.date} today={today} />
      </h3>
      {own.length + runs.length > 0 && (
        <EventList events={own} label={dayLabel(d.date)} showSource={showSource} wrap className="xl:w-full">
          <AgentRuns date={d.date} runs={runs} showSource={showSource} />
        </EventList>
      )}
    </li>
  );
}

/**
 * Week: Monday to Sunday as seven columns split by 1px lines from `xl` up, so the week fits the card with no sideways
 * scroll, each a heading (weekday and number) over its events; below `xl` one row per day, the weekday over the number
 * in a narrow column at the left and the events beside it, so every day's events start on one line. An unsynced day
 * is shaded.
 */
export function WeekDays({ label, days, today, showSource }: GridProps) {
  return (
    <ol aria-label={label} className="grid grid-cols-1 divide-y divide-border xl:grid-cols-7 xl:divide-x xl:divide-y-0">
      {days.map((d) => (
        <WeekDay key={d.date} d={d} today={today} showSource={showSource} />
      ))}
    </ol>
  );
}

/**
 * One month cell from `sm` up, every cell the same height: the day's number at the top right, then its events, all of
 * them when they fit MONTH_SLOTS rows, else as many as leave a row for "+N more" (monthFit), which opens the day's
 * whole list of them; the agent runs' line takes one of those rows. A day outside the month is faint; an unsynced
 * cell is shaded.
 */
function MonthCell({ day, today, outside, showSource }: { day: CalendarDay; today: string; outside: boolean; showSource: boolean }) {
  const { own, runs } = entriesOf(day);
  const { shown, more } = monthFit(own.length, runs.length > 0 ? MONTH_SLOTS - 1 : MONTH_SLOTS);
  const name = dayLabel(day.date);
  const onClick = useDayClick(day.date);
  return (
    <div
      role="cell"
      data-day={day.date}
      {...(onClick ? { onClick } : {})}
      {...(day.synced ? {} : { "data-not-synced": "" })}
      {...(outside ? { "data-outside": "" } : {})}
      className={cn("flex h-28 min-w-0 flex-col gap-0.5 overflow-hidden p-1", !day.synced && SHADED)}
    >
      <p className="flex justify-end">
        <span className="sr-only">{name}</span>
        <DayNumber date={day.date} today={today} outside={outside} />
      </p>
      {own.length + runs.length > 0 && (
        <EventList events={own.slice(0, shown)} label={name} showSource={showSource}>
          {more > 0 && (
            <FoldRow events={own} name={t("calendarPage.moreOn", { n: more, day: name })} title={longDay(day.date)} showSource={showSource} data-more={day.date}>
              {t("calendarPage.more", { n: more })}
            </FoldRow>
          )}
          <AgentRuns date={day.date} runs={runs} showSource={showSource} narrow />
        </EventList>
      )}
    </div>
  );
}

/**
 * One month cell below `sm`: a button that selects the day, its number over up to three dots in its events' colours, the
 * last one the agent runs' when it has any; its name counts its events and its agent runs. The selected day's list shows under the grid.
 */
function CompactCell({ day, today, outside, selected, onSelect }: { day: CalendarDay; today: string; outside: boolean; selected: boolean; onSelect: () => void }) {
  const { own, runs } = entriesOf(day);
  const n = own.length;
  const events = t(n === 0 ? "calendarPage.dayNone" : n === 1 ? "calendarPage.dayOne" : "calendarPage.dayMany", { day: dayLabel(day.date), n });
  const name = runs.length === 0 ? events : t("calendarPage.dayWithRuns", { events, runs: runsLabel(runs.length) });
  return (
    <div role="cell" data-day={day.date} {...(day.synced ? {} : { "data-not-synced": "" })} {...(outside ? { "data-outside": "" } : {})} className={cn("min-w-0 p-0.5", !day.synced && SHADED)}>
      <ChipButton
        open={false}
        aria-haspopup={undefined}
        aria-expanded={undefined}
        aria-pressed={selected}
        aria-label={name}
        onClick={onSelect}
        className={cn("h-11 flex-col items-center justify-start gap-0.5 pt-1", selected ? cn(INSET_ROW, "bg-selected") : ROW_HOVER)}
      >
        <DayNumber date={day.date} today={today} outside={outside} />
        <span aria-hidden className="flex h-1.5 gap-0.5">
          {own.slice(0, runs.length > 0 ? 2 : 3).map((e) => (
            <span key={`${e.source}:${e.id}`} data-colour className={cn("size-1.5 rounded-pill", colourOf(e.source))} />
          ))}
          {runs.length > 0 && <span data-colour className={cn("size-1.5 rounded-pill bg-current", AGENT_TONE)} />}
        </span>
      </ChipButton>
    </div>
  );
}

/**
 * Month: a Monday-first `role=table` grid of whole weeks, 7 columns split by 1px lines, the days before and after the
 * month (`month`, "YYYY-MM") faint. From `sm` up each cell lists its events (MonthCell); below `sm` the grid is compact
 * (CompactCell: numbers and dots) and the selected day's events list under it, today's on load when shown.
 */
export function MonthGrid({ label, days, today, showSource, month }: GridProps & { month: string }) {
  const wide = useWide();
  const [picked, setPicked] = useState<string | null>(null);
  if (days.length === 0) return null;
  const weeks = Array.from({ length: Math.ceil(days.length / 7) }, (_, w) => days.slice(w * 7, w * 7 + 7));
  const outside = (d: CalendarDay) => !d.date.startsWith(month);
  const selected = days.find((d) => d.date === picked) ?? days.find((d) => d.date === today) ?? days.find((d) => !outside(d))!;
  const { own, runs } = entriesOf(selected);
  // 2024-01-01 is a Monday: the column heads in the viewer's locale.
  const weekdays = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" }));
  const row = "grid grid-cols-7 divide-x divide-border";
  return (
    <div className="space-y-3">
      <div role="table" aria-label={label} className="divide-y divide-border">
        <div role="row" className={row}>
          {weekdays.map((w, i) => (
            <span key={w} role="columnheader" className={cn("truncate px-1 pb-1 text-xs font-medium sm:text-right sm:px-2", i >= 5 ? "text-text-3" : "text-text-2")}>{w}</span>
          ))}
        </div>
        {weeks.map((week) => (
          <div role="row" key={week[0]!.date} className={row}>
            {week.map((day) =>
              wide ? (
                <MonthCell key={day.date} day={day} today={today} outside={outside(day)} showSource={showSource} />
              ) : (
                <CompactCell key={day.date} day={day} today={today} outside={outside(day)} selected={day.date === selected.date} onSelect={() => setPicked(day.date)} />
              ),
            )}
          </div>
        ))}
      </div>
      {!wide && (
        <section data-selected-day={selected.date} aria-label={dayLabel(selected.date)} className="space-y-1.5 border-t border-border pt-3">
          <h3 className={SUB_TITLE}>{longDay(selected.date)}</h3>
          {own.length + runs.length > 0 ? (
            <EventList events={own} label={dayLabel(selected.date)} showSource={showSource} wrap>
              <AgentRuns date={selected.date} runs={runs} showSource={showSource} />
            </EventList>
          ) : (
            <p className="text-sm text-text-2">{t(selected.synced ? "calendarPage.noEvents" : "calendarPage.dayNotSynced")}</p>
          )}
        </section>
      )}
    </div>
  );
}
