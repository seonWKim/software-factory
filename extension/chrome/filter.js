// The event filter (design 09-my-day): decides, before anything is queued, whether a tab becomes an event. It drops
// incognito tabs and windows, every page that is not http or https, and every host the skip and allow lists refuse
// (the lists the factory's intake answers with). The factory filters again on its side. Pure: no chrome API here.

/** The schemes a page must have to be recorded. */
export const WEB_SCHEMES = ["http:", "https:"];

/** The kinds an event may carry. */
export const KINDS = ["visit", "focus", "close"];

/** Longest url and title sent, so a batch stays under the intake's body limit. */
export const MAX_URL = 2048;
export const MAX_TITLE = 300;

/** Whether `host` or a domain it is under is in `list` (lower-case hosts), as the factory's hostAllowed reads it. */
const listed = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** False for a host on the skip list (or under one), or outside a non-empty allow list; the skip list wins. */
export function hostAllowed(host, lists) {
  const h = host.toLowerCase();
  const skip = lists?.skip_hosts ?? [];
  const allow = lists?.allow_hosts ?? [];
  if (listed(h, skip)) return false;
  return allow.length === 0 || listed(h, allow);
}

/** The page's URL object when it is an http or https page with a host, else null. */
export function webPage(url) {
  if (typeof url !== "string") return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  return WEB_SCHEMES.includes(u.protocol) && u.hostname !== "" ? u : null;
}

/**
 * The event for `tab` in `win`, or null when it must not be recorded: paused, an incognito tab or window, a page that
 * is not http or https, or a host the lists refuse. `kind` and `duration_ms` are added only when given and valid.
 */
export function eventFor(tab, win, { lists, paused, at, kind, duration_ms }) {
  if (paused) return null;
  if (!tab || tab.incognito || win?.incognito) return null;
  const page = webPage(tab.url);
  if (page === null || !hostAllowed(page.hostname, lists)) return null;
  const event = { host: page.hostname.toLowerCase(), url: tab.url.slice(0, MAX_URL), title: String(tab.title ?? "").slice(0, MAX_TITLE), at };
  if (KINDS.includes(kind)) event.kind = kind;
  if (Number.isSafeInteger(duration_ms) && duration_ms >= 0) event.duration_ms = duration_ms;
  return event;
}
