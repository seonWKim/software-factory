// A time range a read asks for (design 06-efficiency): a duration ending now (`range=24h`, `range=30d`) or explicit
// `from` and `to` ISO times, at most TIME_RANGE_MAX_DAYS long, and the range of the same length just before it, for a
// comparison. Any read that shows figures over a chosen period takes the same query fields through parseTimeRange,
// so the dashboard's range control works for each. Pure: the caller gives `now`.

import { DAY_MS } from "../shared/time.js";

const HOUR_MS = 3_600_000;
/** The longest range a read takes. */
export const TIME_RANGE_MAX_DAYS = 365;

/** [from, to) in ms. */
export interface TimeRange {
  from: number;
  to: number;
}

/** A duration as written: a whole number of hours or days ("24h", "7d"). */
const DURATION = /^([1-9]\d{0,5})([hd])$/;

/** A duration's length in ms ("36h", "7d"), or null when it is not one. */
export function durationMs(text: string): number | null {
  const m = DURATION.exec(text);
  return m ? Number(m[1]) * (m[2] === "h" ? HOUR_MS : DAY_MS) : null;
}

/** The range of the same length that ends where `r` starts. */
export const previousRange = (r: TimeRange): TimeRange => ({ from: r.from - (r.to - r.from), to: r.from });

/**
 * The range a query asks for, as of `now` (ms): `range` (a duration ending now) or `from` with an optional `to` (ISO
 * times; `to` defaults to now and a later one is cut to now), else `fallback` (a duration) ending now. An error for
 * both kinds at once, a bad duration or time, an empty range, or one longer than TIME_RANGE_MAX_DAYS.
 */
export function parseTimeRange(params: URLSearchParams, now: number, fallback: string): TimeRange | { error: string } {
  const range = params.get("range");
  const fromText = params.get("from");
  const toText = params.get("to");
  if (range !== null && (fromText !== null || toText !== null)) return { error: "Give range or from and to, not both." };
  if (fromText === null && toText !== null) return { error: "to needs a from." };
  let r: TimeRange;
  if (fromText !== null) {
    const from = Date.parse(fromText);
    const to = toText === null ? now : Date.parse(toText);
    if (Number.isNaN(from) || Number.isNaN(to)) return { error: "from and to must be ISO times." };
    r = { from, to: Math.min(to, now) };
  } else {
    const ms = durationMs(range ?? fallback);
    if (ms === null) return { error: "range must be a whole number of hours or days, such as 24h or 7d." };
    r = { from: now - ms, to: now };
  }
  if (r.to <= r.from) return { error: "The range must be longer than 0: from before to, and before now." };
  if (r.to - r.from > TIME_RANGE_MAX_DAYS * DAY_MS) return { error: `The range must be at most ${TIME_RANGE_MAX_DAYS} days.` };
  return r;
}
