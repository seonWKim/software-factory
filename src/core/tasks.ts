import type { Timestamp } from "../shared/types.js";
import type { DoneWindow, DueDay, Recurrence, Task, TaskEdit, TaskTime } from "../shared/stores/tasks.js";

/**
 * Plain tasks (design 02-tasks, issue #606): a to-do the owner keeps beside the work items, stored in
 * `controller_tasks`, never a work item, so triage never reads one. No repository: `list` is a free label, and
 * `projects` the task projects' slugs (src/core/projects.ts) a quick add or an edit links it to.
 */

/** The longest task description stored, after trimming. */
export const MAX_TASK_BODY = 20_000;

/** A description as stored: trimmed, null when empty (cleared); refused when longer than MAX_TASK_BODY. Pure. */
export function taskBody(raw: string): { ok: true; body: string | null } | { ok: false; reason: string } {
  const body = raw.trim();
  if (body.length > MAX_TASK_BODY) return { ok: false, reason: `a description must be at most ${MAX_TASK_BODY} characters` };
  return { ok: true, body: body === "" ? null : body };
}

/** Why a project slug a task add or edit names is refused. */
export function projectRefusal(slug: string, reason: "not_found" | "archived"): string {
  return reason === "archived" ? `project "${slug}" is archived; restore it first` : `no project "${slug}"`;
}

/**
 * Thrown by the store's addTask, addSubTask and updateTask inside their transaction when `projects` names an unknown
 * or archived project, so the task row, its links and the edit all roll back. The message is projectRefusal's.
 */
export class ProjectRefused extends Error {
  constructor(
    readonly slug: string,
    readonly reason: "not_found" | "archived",
  ) {
    super(projectRefusal(slug, reason));
    this.name = "ProjectRefused";
  }
}

/** How many days a done task stays on the Tasks page after it was done (design 02-tasks, done tasks stay). */
export const DONE_WINDOW_DAYS = 30;

/** The window of DONE_WINDOW_DAYS days that ends at `before`, or at `now` with no upper bound (the Tasks page's read). Pure. */
export function doneWindow(now: Date, before: Timestamp | null): DoneWindow {
  const end = before === null ? now.getTime() : Date.parse(before);
  return { from: new Date(end - DONE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString() as Timestamp, before };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The calendar date of `now` in this process's time zone, `YYYY-MM-DD`; `days` later when given. */
export function localDate(now: Date, days = 0): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A due day as a date: today and tomorrow against `now`, the store's injected Clock. */
export function dueDate(due: DueDay, now: Date): string {
  return "date" in due ? due.date : localDate(now, due.days_from_today);
}

/**
 * `task` with the fields `edit` names (today and tomorrow against `now`), as quick-add would store them: a due time
 * on an undated task makes it due today; a recurrence needs a due date. Pure.
 */
export function applyTaskEdit(task: Task, edit: TaskEdit, now: Date): Task | { refused: "needs_due_date"; recurrence: Recurrence } {
  // The project links are no field of the row.
  const { due, projects: _links, ...fields } = edit;
  const named = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const next: Task = { ...task, ...named, due_date: due === undefined ? task.due_date : due === null ? null : dueDate(due, now) };
  if (next.due_date === null && next.due_time !== null) next.due_date = localDate(now);
  // A new time gets its own reminder.
  if (next.due_date !== task.due_date || next.due_time !== task.due_time) next.reminded_at = null;
  return next.recurrence !== null && next.due_date === null ? { refused: "needs_due_date", recurrence: next.recurrence } : next;
}

/** The next occurrence's due date: a day or a week later, or a month later on the same day (the month's last day when shorter). */
export function nextDueDate(date: string, every: Recurrence): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  if (every !== "month") {
    const next = new Date(Date.UTC(y, m - 1, d + (every === "day" ? 1 : 7)));
    return next.toISOString().slice(0, 10);
  }
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const next = new Date(Date.UTC(y, m, Math.min(d, last)));
  return next.toISOString().slice(0, 10);
}

/** A task's short ID, as work items have one: the 8 hex characters after `tk_`; any other ID as it is. */
export const shortTaskId = (id: string): string => /^tk_([0-9a-f]{8})/.exec(id)?.[1] ?? id;

const DUE_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const DUE_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** A due date (and time) in the dashboard's words: "Tue, Dec 8" or "Tue, Dec 8, 9:00 AM". Pure: the fields as given, no time zone. */
export function dueWords(date: string, time: string | null): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [h, min] = (time ?? "00:00").split(":").map(Number) as [number, number];
  return (time === null ? DUE_DAY : DUE_TIME).format(new Date(Date.UTC(y, m - 1, d, h, min))).replace(/\u202f/g, " ");
}

/**
 * One line per task: its short ID, title, due words, priority (`!1`), list (`#label`), with `projects` given (`task list`)
 * its projects (`+a,+b`, sorted), recurrence and a sub-task's parent; an unset field prints nothing.
 */
export function taskLine(t: Task, projects?: readonly string[]): string {
  return [shortTaskId(t.id), t.title, t.due_date === null ? null : dueWords(t.due_date, t.due_time), t.priority === null ? null : `!${t.priority}`,
    t.list === null ? null : "#" + t.list, projects && projects.length > 0 ? [...projects].sort().map((s) => `+${s}`).join(",") : null,
    t.recurrence === null ? null : `every ${t.recurrence}`, t.parent_task_id === null ? null : `sub of ${shortTaskId(t.parent_task_id)}`]
    .filter((x) => x !== null).join("\t");
}

/** The longest duration a task takes: one day. */
const MAX_DURATION_MINUTES = 24 * 60;

/** Why `n` is not a duration in minutes (a whole number from 1 to MAX_DURATION_MINUTES), or null. */
export function durationError(n: unknown): string | null {
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_DURATION_MINUTES
    ? null : `a duration must be 1 to ${MAX_DURATION_MINUTES} minutes (e.g. 45m, 1h or 1h30m)`;
}

/** The poll window: how long after its time a task's reminder may still be sent; a controller down longer sends none for it. */
const REMINDER_LOOKBACK_MS = 5 * 60 * 1000;

/** `HH:MM` on the local day `date`, as an instant in this process's time zone. */
function localInstant(date: string, time: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [h, min] = time.split(":").map(Number) as [number, number];
  return new Date(y, m - 1, d, h, min);
}

/** The local days whose tasks a reminder pass at `now` reads: from the lookback's date through today. */
export const reminderDays = (now: Date): { from: string; to: string } => ({ from: localDate(new Date(now.getTime() - REMINDER_LOOKBACK_MS)), to: localDate(now) });

/** Whether `now` sends the task's reminder: open, timed, not yet reminded, its time come and at most REMINDER_LOOKBACK_MS ago. Pure. */
export function reminderDue(t: Task, now: Date): t is Task & TaskTime {
  if (t.done_at !== null || t.reminded_at !== null || t.due_date === null || t.due_time === null) return false;
  const late = now.getTime() - localInstant(t.due_date, t.due_time).getTime();
  return late >= 0 && late <= REMINDER_LOOKBACK_MS;
}

/** How many days after today the Upcoming view runs to; it starts today. */
const UPCOMING_DAYS = 7;

/** A stored calendar event as the views take it (the calendar component's read, design 02-tasks). Times are ISO instants. */
interface CalendarEventInput {
  source: string;
  id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
}

/** An event placed on one day beside the tasks. `time`: local `HH:MM` it starts that day ("00:00" when it began on an earlier day); null all day. */
interface DayEvent extends CalendarEventInput {
  kind: "event";
  time: string | null;
}

/** One entry of a day: a task, or an event (`kind: "event"`). */
export type DayEntry = Task | DayEvent;

const isEvent = (e: DayEntry): e is DayEvent => "kind" in e && e.kind === "event";

interface TaskDay {
  date: string;
  /** The day's tasks and events, in the order dayEntries gives. */
  tasks: DayEntry[];
}

/**
 * The dashboard's views of the tasks, open and done (the done window's, design 02-tasks, done tasks stay), and the
 * stored calendar events (design 02-tasks), each task placed by its due date, a done one as an open one, and each event
 * by the local days it overlaps, against `now`'s calendar date in this process's time zone, so the day ends at local
 * midnight. Today: overdue tasks (open and due before today; a done task is never overdue) first, then today's tasks and events, then the
 * open undated tasks created on today's local date.
 * Upcoming: today through UPCOMING_DAYS days after it, one entry per day that has a task or an event (the Tasks page
 * shows the days after today). Projects: every task, undated included, by its
 * list label (unlabelled last), each by due date (undated last): the Tasks page's All view.
 */
interface TaskViews {
  today_date: string;
  today: { overdue: Task[]; due: DayEntry[] };
  upcoming: TaskDay[];
  projects: { list: string | null; tasks: Task[] }[];
}

/** Due date, then due time (untimed last in its day), then priority (unset last), then age. Undated sorts last. */
function byDue(a: Task, b: Task): number {
  const key = (t: Task) => [t.due_date ?? "9999-99-99", t.due_time ?? "99:99", String(t.priority ?? 9), t.created_at, t.id].join(" ");
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

/** The local day `date` (`YYYY-MM-DD`) as instants: its local midnight and the next one, in this process's time zone. Pure. */
export function dayBounds(date: string): { from: number; to: number } {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return { from: new Date(y, m - 1, d).getTime(), to: new Date(y, m - 1, d + 1).getTime() };
}

/** The events that overlap the local day `date`, in the given order, each with its start time on that day. */
function eventsOn(events: readonly CalendarEventInput[], date: string): DayEvent[] {
  const { from, to } = dayBounds(date);
  const out: DayEvent[] = [];
  for (const e of events) {
    const start = Date.parse(e.starts_at);
    const end = Date.parse(e.ends_at);
    if (!(start < to && (end > from || start >= from))) continue;
    const s = new Date(Math.max(start, from));
    out.push({ ...e, kind: "event", time: e.all_day ? null : `${pad(s.getHours())}:${pad(s.getMinutes())}` });
  }
  return out;
}

/**
 * One day's entries: all-day events first, then timed tasks and events by time (a task before an event at the same
 * minute), then the untimed tasks in the order given. `tasks` comes sorted by byDue.
 */
function dayEntries(tasks: readonly Task[], events: readonly DayEvent[]): DayEntry[] {
  const time = (e: DayEntry) => (isEvent(e) ? e.time : e.due_time) ?? "";
  const timed = [...tasks.filter((t) => t.due_time !== null), ...events.filter((e) => e.time !== null)].sort((a, b) => time(a).localeCompare(time(b)));
  return [...events.filter((e) => e.time === null), ...timed, ...tasks.filter((t) => t.due_time === null)];
}

/**
 * Each local day from `from` through `to` (`YYYY-MM-DD`, inclusive), with the events that overlap it (eventsOn's
 * rule, in this process's time zone): all-day first, then timed ones by time. The Calendar page's read. Pure.
 */
export function calendarDays(events: readonly CalendarEventInput[], from: string, to: string): { date: string; events: DayEvent[] }[] {
  const start = new Date(dayBounds(from).from);
  const out: { date: string; events: DayEvent[] }[] = [];
  for (let n = 0, date = from; date <= to; n++, date = localDate(start, n)) {
    out.push({ date, events: dayEntries([], eventsOn(events, date)) as DayEvent[] });
  }
  return out;
}

export function taskViews(tasks: readonly Task[], now: Date, events: readonly CalendarEventInput[] = []): TaskViews {
  const today = localDate(now);
  const sorted = [...tasks].sort(byDue);
  // A done task is never overdue, also one done today; the page lists a done past-due task under Done.
  const overdue = (t: Task) => t.due_date !== null && t.due_date < today && t.done_at === null;
  const day = (date: string) => dayEntries(sorted.filter((t) => t.due_date === date), eventsOn(events, date));
  // An open undated task added today is listed in Today, after the dated ones (byDue sorts undated last).
  const addedToday = (t: Task) => t.due_date === null && t.done_at === null && localDate(new Date(t.created_at)) === today;
  const todays = dayEntries(sorted.filter((t) => t.due_date === today || addedToday(t)), eventsOn(events, today));
  const upcoming: TaskDay[] = [];
  for (let n = 0; n <= UPCOMING_DAYS; n++) {
    const date = localDate(now, n);
    const entries = day(date);
    if (entries.length > 0) upcoming.push({ date, tasks: entries });
  }
  const lists = [...new Set(sorted.map((t) => t.list))].sort((a, b) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)));
  return {
    today_date: today,
    today: { overdue: sorted.filter(overdue), due: todays },
    upcoming,
    projects: lists.map((list) => ({ list, tasks: sorted.filter((t) => t.list === list) })),
  };
}
