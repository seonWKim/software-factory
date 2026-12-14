// Times and cadences in words for text a model repeats to the owner (the chat's digest and reads, design
// 04-chat-agent), so no reply converts a UTC time or guesses the unit of a cadence. Pure: the caller gives the time now.

import { isRecord } from "./is-record.js";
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

/** An ISO instant in this process's time zone with its offset, `2026-11-20 01:11 +09:00` (the CLI's form); the text as is when it is not one. */
export function localWithOffset(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} ` +
    `${off < 0 ? "-" : "+"}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** A UTC (or offset) time standing as a word of its own: not one in quotes (code), an ID or a link. */
const INSTANT = /(?<=^|[\s([`])\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)(?=$|[\s)\]`,;]|[.:](?:\s|$))/g;

/** JSON text (a log line, a stored value) with its times local; null for any other text, or one with no time to change. */
function localJson(text: string, now: Date): string | null {
  if (!/^[[{"]/.test(text)) return null;
  try {
    const value: unknown = JSON.parse(text), local = JSON.stringify(localTimes(value, now));
    return local === JSON.stringify(value) ? null : local;
  } catch {
    return null;
  }
}

/** Every time in the strings of a value, at any depth, as whenText says it. */
export function localTimes(value: unknown, now: Date): unknown {
  if (typeof value === "string") return localJson(value, now) ?? value.replace(INSTANT, (at) => whenText(at, now));
  if (Array.isArray(value)) return value.map((v) => localTimes(v, now));
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, localTimes(v, now)])) : value;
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
