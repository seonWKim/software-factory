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

// Flow steps (design 09-my-day): the content script on an opted-in host (any host under scope "all") reports what the owner did on a page; the
// worker rebuilds each step here from the allowed fields only, so nothing else a page could add ever leaves the browser.

/** The actions a step may carry. */
export const STEP_ACTIONS = ["click", "input", "submit", "select"];
/** Longest control name sent; the factory cuts it to the same length. */
export const MAX_NAME = 80;
/** Longest control role sent (an ARIA role or a tag name). */
export const MAX_ROLE = 40;

/**
 * Whether steps may be recorded on `host`: the skip and allow lists let it through and, unless `scope` is "all", it is
 * (or is under) an opted-in host. The factory reads `activity.steps_scope` the same way.
 */
export function stepHostAllowed(host, lists, stepsHosts, scope) {
  const h = host.toLowerCase();
  if (scope === "all") return hostAllowed(h, lists);
  return Array.isArray(stepsHosts) && listed(h, stepsHosts) && hostAllowed(h, lists);
}

const text = (v, max) => [...(typeof v === "string" ? v : "")].slice(0, max).join("");

/**
 * The step to queue for `raw` (what the content script sent) from `tab` in `win` on the page `url`, or null when it must
 * not be recorded: paused, an incognito tab or window, a page that is not http or https, a host that is not opted in
 * (unless `stepsScope` is "all") or that the lists refuse, an unknown action or a bad order. It keeps only url, at, action, role, name and order.
 */
export function stepFor(raw, tab, win, { lists, stepsHosts, stepsScope, paused, url, at }) {
  if (paused) return null;
  if (!tab || tab.incognito || win?.incognito) return null;
  const page = webPage(url);
  if (page === null || !stepHostAllowed(page.hostname, lists, stepsHosts, stepsScope)) return null;
  if (!raw || !STEP_ACTIONS.includes(raw.action) || !Number.isSafeInteger(raw.order) || raw.order < 0) return null;
  const ms = Date.parse(raw.at);
  return {
    url: url.slice(0, MAX_URL),
    at: Number.isNaN(ms) ? at : new Date(ms).toISOString(),
    action: raw.action,
    role: text(raw.role, MAX_ROLE),
    name: text(raw.name, MAX_NAME),
    order: raw.order,
  };
}
