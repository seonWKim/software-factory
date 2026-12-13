// Times and cadences in words for text a model repeats to the owner (the chat's digest and reads, design
// 04-chat-agent), so no reply converts a UTC time or guesses the unit of a cadence. Pure: the caller gives the time now.

import type { Cadence } from "./stores/schedule-cadence.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number): string => String(n).padStart(2, "0");
const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** Midnight at the start of `at`'s day, in this computer's time zone. */
function dayStart(at: Date): number {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return count(minutes, "minute");
  return minutes < 48 * 60 ? count(Math.round(minutes / 60), "hour") : count(Math.round(minutes / 1440), "day");
}

/** "today 01:36 (50 minutes ago)", "tomorrow 09:00 (in 7 hours)", "12 Dec 23:50 (3 days ago)", in this computer's time zone; text that is no time as it is. */
export function whenText(at: string, now: Date): string {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return at;
  const days = Math.round((dayStart(t) - dayStart(now)) / 86_400_000);
  const day = days === 0 ? "today" : days === -1 ? "yesterday" : days === 1 ? "tomorrow" : `${t.getDate()} ${MONTHS[t.getMonth()]}`;
  const ms = now.getTime() - t.getTime();
  const away = Math.abs(ms) < 60_000 ? "now" : ms > 0 ? `${span(ms)} ago` : `in ${span(-ms)}`;
  return `${day} ${two(t.getHours())}:${two(t.getMinutes())} (${away})`;
}

const DAYS: Record<string, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** What a cadence repeats on, as the Schedules page words it: "every 10 hours", "every day at 09:00", "weekly on Mon, Fri at 09:00"; null (a trigger instead) is each merge. */
export function cadenceWords(c: Cadence | null): string {
  if (c === null) return "on each merge";
  const spec = c.spec.trim();
  if (c.kind === "interval" && /^[1-9]\d*$/.test(spec)) {
    const minutes = Number(spec);
    const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
    return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
  }
  if (c.kind === "daily") return `every day at ${spec}`;
  const weekly = c.kind === "weekly" ? /^([a-z,]+)\s+(\d{2}:\d{2})$/i.exec(spec) : null;
  if (weekly) return `weekly on ${weekly[1]!.toLowerCase().split(",").map((d) => DAYS[d] ?? d).join(", ")} at ${weekly[2]}`;
  return `by the ${c.kind} rule ${spec}`;
}
