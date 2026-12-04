// The sender (design 09-my-day): queues events in chrome.storage.local, posts them in batches with the paired token to
// the factory's intake, retries with backoff through chrome.alarms, and keeps pairing, pause and the badge. Every
// piece of state is in chrome.storage.local, because a Manifest V3 service worker can stop at any time; nothing here
// waits on the factory before the browser goes on. `deps` is `{ chrome, fetch, now }`, so tests pass fakes.

import { eventFor, hostAllowed } from "./filter.js";

/** The intake route; no other route is called. */
export const INGEST_PATH = "/api/v1/activity/ingest";
/** The factory's address before the owner changes it (the dashboard's default port). */
export const DEFAULT_BASE = "http://localhost:4310";
/** Most events kept while the factory is down; past it the oldest are dropped first. */
export const QUEUE_LIMIT = 500;
/** Most events in one post, so a body stays under the intake's 64 KB limit. */
export const BATCH_SIZE = 20;
/** How often the skip and allow lists are fetched again. */
export const REFRESH_MINUTES = 30;
/** The first retry's delay (Chrome's shortest alarm), doubled per failure up to the last. */
export const FIRST_RETRY_MINUTES = 0.5;
export const LAST_RETRY_MINUTES = 30;
/** How long one post may take before it counts as failed. */
export const POST_TIMEOUT_MS = 10_000;

export const FLUSH_ALARM = "flush";
export const REFRESH_ALARM = "refresh-lists";
export const PAUSED_BADGE = "paused";

/** The stored state, each key with its default. */
const DEFAULTS = { token: "", base: DEFAULT_BASE, queue: [], lists: null, paused: false, connected: false, attempts: 0 };

async function load(deps) {
  return { ...DEFAULTS, ...(await deps.chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

const save = (deps, values) => deps.chrome.storage.local.set(values);

// Record and flush both change the queue; one chain keeps their read-and-write steps apart inside this worker.
let chain = Promise.resolve();
function serial(step) {
  const run = chain.then(step, step);
  chain = run.catch(() => undefined);
  return run;
}

/** The delay of the retry after `attempts` failures, in minutes. */
export function backoffMinutes(attempts) {
  return Math.min(FIRST_RETRY_MINUTES * 2 ** Math.max(0, attempts - 1), LAST_RETRY_MINUTES);
}

/** `queue` with `events` added at the end, keeping at most QUEUE_LIMIT, the oldest dropped first. */
export function bounded(queue, events) {
  const next = [...queue, ...events];
  return next.length > QUEUE_LIMIT ? next.slice(next.length - QUEUE_LIMIT) : next;
}

/** What the popup shows: paused, paired or not connected. */
export async function status(deps) {
  const s = await load(deps);
  if (s.paused) return "paused";
  return s.token !== "" && s.connected ? "paired" : "not_connected";
}

/**
 * Queues the event for `tab` in `win` unless the filter drops it, or the extension is paused or not paired yet (it
 * has no skip list before pairing). Never waits on the factory: the post is left to the flush alarm.
 * `extra` may carry `kind` and `duration_ms`. Returns whether it queued one.
 */
export function record(deps, tab, win, extra = {}) {
  return serial(async () => {
    const s = await load(deps);
    if (s.token === "" || s.lists === null) return false;
    const event = eventFor(tab, win, { ...extra, lists: s.lists, paused: s.paused, at: deps.now().toISOString() });
    if (event === null) return false;
    await save(deps, { queue: bounded(s.queue, [{ ...event, q: crypto.randomUUID() }]) });
    await scheduleFlush(deps, FIRST_RETRY_MINUTES, false);
    return true;
  });
}

/** Sets the flush alarm `minutes` from now; with `replace` false, an alarm already set is kept. */
async function scheduleFlush(deps, minutes, replace) {
  if (!replace && (await deps.chrome.alarms.get(FLUSH_ALARM))) return;
  await deps.chrome.alarms.create(FLUSH_ALARM, { delayInMinutes: minutes });
}

/** One POST of `events` with the token; the answer's status and JSON body, or status 0 when the factory is down. */
async function post(deps, s, events) {
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(POST_TIMEOUT_MS) : undefined;
    const r = await deps.fetch(`${s.base}${INGEST_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: s.token, events }),
      ...(signal ? { signal } : {}),
    });
    let body = null;
    try {
      body = await r.json();
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/** The lists from an intake answer, or null when it has none. */
const listsOf = (body) =>
  body && Array.isArray(body.skip_hosts) && Array.isArray(body.allow_hosts) ? { skip_hosts: body.skip_hosts, allow_hosts: body.allow_hosts } : null;

/** Counts a failure and sets the retry alarm by backoff. */
async function retryLater(deps, attempts) {
  await save(deps, { attempts });
  await scheduleFlush(deps, backoffMinutes(attempts), true);
}

/**
 * Posts the queue in batches. While paused or not paired it sends nothing. An event the current lists refuse is
 * dropped without being sent. A sent batch leaves the queue; a down factory (no answer, or 5xx) keeps the queue and
 * retries by backoff; 401 or 403 marks it not connected until the owner pairs again; 400 or 413 drops that batch,
 * which the intake will never take. Returns how many events it sent.
 */
export async function flush(deps) {
  let sent = 0;
  for (;;) {
    const s = await load(deps);
    if (s.paused || s.token === "" || !s.connected) return sent;
    const lists = s.lists ?? { skip_hosts: [], allow_hosts: [] };
    const queue = s.queue.filter((e) => hostAllowed(e.host, lists));
    const refused = s.queue.filter((e) => !hostAllowed(e.host, lists));
    if (refused.length > 0) await serial(() => dropIds(deps, new Set(refused.map((e) => e.q))));
    if (queue.length === 0) {
      await save(deps, { attempts: 0 });
      return sent;
    }
    const batch = queue.slice(0, BATCH_SIZE);
    const r = await post(deps, s, batch.map(({ q, ...event }) => event));
    if (r.status === 0 || r.status >= 500) {
      await retryLater(deps, s.attempts + 1);
      return sent;
    }
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      await save(deps, { connected: false });
      return sent;
    }
    await serial(() => dropIds(deps, new Set(batch.map((e) => e.q))));
    if (r.status === 200) {
      sent += batch.length;
      const fresh = listsOf(r.body);
      await save(deps, { attempts: 0, ...(fresh ? { lists: fresh } : {}) });
    }
  }
}

/** Removes the queued events with these ids, whatever was added meanwhile. */
async function dropIds(deps, ids) {
  const { queue } = await load(deps);
  await save(deps, { queue: queue.filter((e) => !ids.has(e.q)) });
}

/**
 * Pairs with the token the owner pasted from the dashboard: stores it, and checks it by posting an empty batch to the
 * intake, whose answer carries the skip and allow lists. Sets the 30-minute list refresh alarm. Returns the status.
 */
export async function pair(deps, token, base = DEFAULT_BASE) {
  await save(deps, { token: token.trim(), base: base.trim().replace(/\/+$/, "") || DEFAULT_BASE, connected: false });
  const connected = await refreshLists(deps);
  await deps.chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINUTES });
  if (connected) await scheduleFlush(deps, FIRST_RETRY_MINUTES, false);
  return status(deps);
}

/** Fetches the skip and allow lists by posting an empty batch; an answer without them marks it not connected. */
export async function refreshLists(deps) {
  const s = await load(deps);
  if (s.token === "") return false;
  const r = await post(deps, s, []);
  const lists = r.status === 200 ? listsOf(r.body) : null;
  if (lists) await save(deps, { lists, connected: true });
  else if (r.status !== 0 && r.status < 500) await save(deps, { connected: false });
  return lists !== null;
}

/** Pauses or resumes at once: while paused nothing is recorded or sent, and the badge shows "paused". */
export async function setPaused(deps, paused) {
  await save(deps, { paused });
  await showBadge(deps, paused);
  if (!paused) await scheduleFlush(deps, FIRST_RETRY_MINUTES, false);
  return status(deps);
}

async function showBadge(deps, paused) {
  await deps.chrome.action.setBadgeText({ text: paused ? PAUSED_BADGE : "" });
}

/** Runs the alarm's work: a flush, or a list refresh followed by a flush. */
export async function onAlarm(deps, alarm) {
  if (alarm.name === REFRESH_ALARM) {
    await refreshLists(deps);
    await flush(deps);
  } else if (alarm.name === FLUSH_ALARM) {
    await flush(deps);
  }
}

/** On browser start or install: the badge follows the stored pause, and a paired extension keeps its refresh alarm. */
export async function restore(deps) {
  const s = await load(deps);
  await showBadge(deps, s.paused);
  if (s.token !== "" && !(await deps.chrome.alarms.get(REFRESH_ALARM))) {
    await deps.chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINUTES });
  }
  if (s.queue.length > 0) await scheduleFlush(deps, FIRST_RETRY_MINUTES, false);
}
