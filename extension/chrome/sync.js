// The sender (design 09-my-day): queues page events and flow steps in chrome.storage.local, each in its own queue,
// posts each queue in batches with the paired token (events to the intake, steps to the steps route), retries with
// backoff through chrome.alarms, keeps pairing, pause and the badge, and registers the content script for the opted-in
// hosts (every site under steps_scope "all", once the owner grants all sites). Every piece of state is in chrome.storage.local, because a Manifest V3 service worker can stop at any time;
// nothing here waits on the factory before the browser goes on. `deps` is `{ chrome, fetch, now }`, so tests pass fakes.

import { AGENT_ACTIVE_PATH, AGENT_ALARM, AGENT_POLL_MINUTES, applyActive, expire } from "./agent-group.js";
import { eventFor, hostAllowed, stepFor, stepHostAllowed, webPage } from "./filter.js";

/** The intake route, for page events; its answer carries the lists. */
export const INGEST_PATH = "/api/v1/activity/ingest";
/** The steps route, for flow steps. */
export const STEPS_PATH = "/api/v1/activity/steps";
/** The automation route the runner claims a confirmed run at; `/<id>/step` and `/<id>/finish` under it take its results. */
export const PENDING_PATH = "/api/v1/automation/pending";
/** The factory's address before the owner changes it (the dashboard's default port). */
export const DEFAULT_BASE = "http://localhost:4310";
/** Most events kept while the factory is down; past it the oldest are dropped first. */
export const QUEUE_LIMIT = 500;
/** Most events in one post, so a body stays under the intake's 64 KB limit. */
export const BATCH_SIZE = 20;
/** How often the skip, allow and opt-in lists are fetched again. */
export const REFRESH_MINUTES = 30;
/** The first retry's delay (Chrome's shortest alarm), doubled per failure up to the last. */
export const FIRST_RETRY_MINUTES = 0.5;
export const LAST_RETRY_MINUTES = 30;
/** How long one post may take before it counts as failed. */
export const POST_TIMEOUT_MS = 10_000;

export const FLUSH_ALARM = "flush";
export const STEPS_FLUSH_ALARM = "flush-steps";
export const REFRESH_ALARM = "refresh-lists";
export const RUN_ALARM = "run-poll";
export const RUN_POLL_MINUTES = 0.5;
export const PAUSED_BADGE = "paused";
/** The content script's id, and its files in the order Chrome runs them. */
export const CONTENT_SCRIPT_ID = "myday-steps";
export const CONTENT_FILES = ["steps.js", "content.js"];
/** The message type content.js sends a step with (steps.js MESSAGE). */
export const STEP_MESSAGE = "myday-step";

/** The stored state, each key with its default. */
const DEFAULTS = {
  token: "", base: DEFAULT_BASE, queue: [], lists: null, steps_hosts: [], steps_scope: "listed", paused: false, connected: false, attempts: 0,
  steps_queue: [], steps_attempts: 0,
};

/**
 * The two queues, one sender: each has its own stored queue and failure count, route, body field and flush alarm, and
 * the same batches, backoff and answers. `keeps` says whether the current lists still let a queued item through.
 */
const VISITS = {
  queue: "queue", attempts: "attempts", path: INGEST_PATH, field: "events", alarm: FLUSH_ALARM,
  keeps: (e, s) => hostAllowed(e.host, s.lists ?? { skip_hosts: [], allow_hosts: [] }),
};
const STEPS = {
  queue: "steps_queue", attempts: "steps_attempts", path: STEPS_PATH, field: "steps", alarm: STEPS_FLUSH_ALARM,
  keeps: (step, s) => {
    const page = webPage(step.url);
    return page !== null && stepHostAllowed(page.hostname, s.lists, s.steps_hosts, s.steps_scope);
  },
};
const LANES = [VISITS, STEPS];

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
    return event !== null && enqueue(deps, s, VISITS, event);
  });
}

/**
 * Queues the step content.js sent from `tab` in `win` on the page `url` unless the step filter drops it: paused, an
 * incognito tab or window, a host not opted in or refused by the lists, or no pairing yet. Only the step fields are
 * kept. Like `record`, it never waits on the factory. Returns whether it queued one.
 */
export function recordStep(deps, raw, tab, win, url) {
  return serial(async () => {
    const s = await load(deps);
    if (s.token === "" || s.lists === null) return false;
    const at = deps.now().toISOString();
    const step = stepFor(raw, tab, win, { lists: s.lists, stepsHosts: s.steps_hosts, stepsScope: s.steps_scope, paused: s.paused, url, at });
    return step !== null && enqueue(deps, s, STEPS, step);
  });
}

/**
 * A message from a page: only a step from this extension's own content script in a tab's top frame is taken, with the
 * page url Chrome gives for that frame (never the one the page reports) and the tab's window for the incognito check.
 */
export async function onStepMessage(deps, msg, sender) {
  if (msg?.type !== STEP_MESSAGE || sender?.id !== deps.chrome.runtime.id || !sender.tab || sender.frameId !== 0) return false;
  let win;
  try {
    win = await deps.chrome.windows.get(sender.tab.windowId);
  } catch {
    win = undefined;
  }
  return recordStep(deps, msg.step, sender.tab, win, sender.url ?? sender.tab.url);
}

/** Adds `item` to the lane's queue with a queue id and sets its flush alarm. */
async function enqueue(deps, s, lane, item) {
  await save(deps, { [lane.queue]: bounded(s[lane.queue], [{ ...item, q: crypto.randomUUID() }]) });
  await scheduleFlush(deps, lane, FIRST_RETRY_MINUTES, false);
  return true;
}

/** Sets the lane's flush alarm `minutes` from now; with `replace` false, an alarm already set is kept. */
async function scheduleFlush(deps, lane, minutes, replace) {
  if (!replace && (await deps.chrome.alarms.get(lane.alarm))) return;
  await deps.chrome.alarms.create(lane.alarm, { delayInMinutes: minutes });
}

/** One POST of `fields` with the token to `path`; its status and JSON body, or status 0 when the factory is down. */
async function post(deps, s, path, fields) {
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(POST_TIMEOUT_MS) : undefined;
    const r = await deps.fetch(`${s.base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: s.token, ...fields }),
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

/** The lists, the opt-in hosts and the steps scope of an intake answer to store, or null when it has no lists. */
function answerLists(body) {
  const lists = listsOf(body);
  if (lists === null) return null;
  return {
    lists,
    ...(Array.isArray(body.steps_hosts) ? { steps_hosts: body.steps_hosts } : {}),
    steps_scope: body.steps_scope === "all" ? "all" : "listed",
  };
}

/** Counts a failure of the lane and sets its retry alarm by backoff. */
async function retryLater(deps, lane, attempts) {
  await save(deps, { [lane.attempts]: attempts });
  await scheduleFlush(deps, lane, backoffMinutes(attempts), true);
}

/**
 * Posts the page events' queue in batches (`lane` picks the steps' queue instead). While paused or not paired it sends
 * nothing. An item the current lists refuse is dropped without being sent. A sent batch leaves the queue; a down
 * factory (no answer, or 5xx) keeps the queue and retries by backoff; 401 or 403 marks it not connected until the owner
 * pairs again; 400 or 413 drops that batch, which the route will never take. Returns how many items it sent.
 */
export async function flush(deps, lane = VISITS) {
  let sent = 0;
  for (;;) {
    const s = await load(deps);
    if (s.paused || s.token === "" || !s.connected) return sent;
    const queue = s[lane.queue].filter((e) => lane.keeps(e, s));
    const refused = s[lane.queue].filter((e) => !lane.keeps(e, s));
    if (refused.length > 0) await serial(() => dropIds(deps, lane, new Set(refused.map((e) => e.q))));
    if (queue.length === 0) {
      await save(deps, { [lane.attempts]: 0 });
      return sent;
    }
    const batch = queue.slice(0, BATCH_SIZE);
    const r = await post(deps, s, lane.path, { [lane.field]: batch.map(({ q, ...item }) => item) });
    if (r.status === 0 || r.status >= 500) {
      await retryLater(deps, lane, s[lane.attempts] + 1);
      return sent;
    }
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      await save(deps, { connected: false });
      return sent;
    }
    await serial(() => dropIds(deps, lane, new Set(batch.map((e) => e.q))));
    if (r.status === 200) {
      sent += batch.length;
      await save(deps, { [lane.attempts]: 0, ...answerLists(r.body) });
    }
  }
}

/** Posts the steps' queue: `flush` on its own queue, with the same batches, backoff and answers. */
export const flushSteps = (deps) => flush(deps, STEPS);

/** Removes the lane's queued items with these ids, whatever was added meanwhile. */
async function dropIds(deps, lane, ids) {
  const s = await load(deps);
  await save(deps, { [lane.queue]: s[lane.queue].filter((e) => !ids.has(e.q)) });
}

/** The all-sites grant: the manifest's optional host permissions, asked for once under steps_scope "all". */
export const ALL_SITES = ["http://*/*", "https://*/*"];
/** The content script's match pattern for every site, once the all-sites grant is given. */
const EVERY_SITE = ["*://*/*"];

/** The match patterns of an opted-in host: the host and every host under it, on http and https. */
export const originsFor = (host) => [`*://*.${host}/*`];

/** The opted-in hosts, each with whether the owner gave the extension access to it. Empty before pairing. */
async function stepHostsAccess(deps) {
  const s = await load(deps);
  if (s.token === "") return [];
  const hosts = s.steps_hosts.filter((h) => typeof h === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h));
  const access = [];
  for (const host of hosts) access.push({ host, granted: await deps.chrome.permissions.contains({ origins: originsFor(host) }) });
  return access;
}

/**
 * What the popup shows for steps: the stored scope; under "all" (when paired) whether the all-sites grant is given and
 * no host rows; under "listed" each opted-in host with its access.
 */
export async function stepsView(deps) {
  const s = await load(deps);
  if (s.steps_scope === "all") {
    const allSites = s.token !== "" && (await deps.chrome.permissions.contains({ origins: ALL_SITES }));
    return { scope: "all", hosts: [], allSites };
  }
  return { scope: "listed", hosts: await stepHostsAccess(deps), allSites: false };
}

/**
 * Registers the content script, replacing what was registered before: under steps_scope "all" for every site once the
 * all-sites grant is given, else for exactly the opted-in hosts the extension has access to. A host removed from the
 * list, access taken back or a scope change loses it here; with no match left, nothing is registered and no page runs
 * extension code. Returns the match patterns it registered.
 */
export async function syncContentScripts(deps) {
  const view = await stepsView(deps);
  const matches = view.scope === "all"
    ? (view.allSites ? EVERY_SITE : [])
    : view.hosts.filter((a) => a.granted).flatMap((a) => originsFor(a.host));
  const scripting = deps.chrome.scripting;
  const registered = await scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  if (registered.length > 0) await scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  if (matches.length > 0) {
    await scripting.registerContentScripts([
      { id: CONTENT_SCRIPT_ID, matches, js: CONTENT_FILES, runAt: "document_idle", allFrames: false, persistAcrossSessions: true },
    ]);
  }
  return matches;
}

/** `syncContentScripts`, kept from stopping the work around it when Chrome refuses (the queues and lists go on). */
async function trySyncContentScripts(deps) {
  try {
    await syncContentScripts(deps);
  } catch {
    // The next list refresh tries again.
  }
}

/**
 * Pairs with the token the owner pasted from the dashboard: stores it, and checks it by posting an empty batch to the
 * intake, whose answer carries the skip and allow lists. Sets the 30-minute list refresh alarm. Returns the status.
 */
export async function pair(deps, token, base = DEFAULT_BASE) {
  await save(deps, { token: token.trim(), base: base.trim().replace(/\/+$/, "") || DEFAULT_BASE, connected: false });
  const connected = await refreshLists(deps);
  await deps.chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINUTES });
  await deps.chrome.alarms.create(AGENT_ALARM, { periodInMinutes: AGENT_POLL_MINUTES });
  await deps.chrome.alarms.create(RUN_ALARM, { periodInMinutes: RUN_POLL_MINUTES });
  if (connected) await scheduleFlushes(deps);
  return status(deps);
}

/**
 * Fetches the skip, allow and opt-in lists and the steps scope by posting an empty batch to the intake (an answer
 * without the lists marks it not connected), then registers the content script for the scope and hosts as they are now.
 */
export async function refreshLists(deps) {
  const s = await load(deps);
  if (s.token === "") return false;
  const r = await post(deps, s, VISITS.path, { [VISITS.field]: [] });
  const fresh = r.status === 200 ? answerLists(r.body) : null;
  if (fresh) await save(deps, { ...fresh, connected: true });
  else if (r.status !== 0 && r.status < 500) await save(deps, { connected: false });
  if (fresh) await trySyncContentScripts(deps);
  return fresh !== null;
}

/** Whether the owner paused the extension. */
export async function isPaused(deps) {
  return (await load(deps)).paused;
}

/**
 * Claims the next confirmed automation run (design 09-my-day, the runner): its id and steps, or null when none is
 * pending, while paused, before pairing, when not connected, or when the factory is down or refuses.
 */
export async function claimRun(deps) {
  const s = await load(deps);
  if (s.paused || s.token === "" || !s.connected) return null;
  const r = await post(deps, s, PENDING_PATH, {});
  const run = r.status === 200 ? r.body?.run : null;
  return run && typeof run.id === "string" && Array.isArray(run.steps) ? run : null;
}

/** Posts one step's result of the claimed run `id`: `step` is 1-based; `{ ok: true, url }` or `{ ok: false, reason }`. */
export async function postStepResult(deps, id, step, result) {
  const s = await load(deps);
  const r = await post(deps, s, `${PENDING_PATH}/${encodeURIComponent(id)}/step`, { step, ...result });
  return r.status === 200;
}

/** Finishes the claimed run `id` once, as `done` or `failed`, with its reason. */
export async function finishRun(deps, id, status, reason) {
  const s = await load(deps);
  const r = await post(deps, s, `${PENDING_PATH}/${encodeURIComponent(id)}/finish`, { status, reason });
  return r.status === 200;
}

/** Posts the claimed run `id`'s one final screenshot (a JPEG data URL). Answers whether the factory stored it. */
export async function postScreenshot(deps, id, screenshot) {
  const s = await load(deps);
  const r = await post(deps, s, `${PENDING_PATH}/${encodeURIComponent(id)}/screenshot`, { screenshot });
  return r.status === 200;
}

/** Sets each queue's flush alarm, keeping one already set. */
async function scheduleFlushes(deps) {
  for (const lane of LANES) await scheduleFlush(deps, lane, FIRST_RETRY_MINUTES, false);
}

/** Pauses or resumes at once: while paused nothing is recorded or sent, and the badge shows "paused". */
export async function setPaused(deps, paused) {
  await save(deps, { paused });
  await showBadge(deps, paused);
  if (!paused) await scheduleFlushes(deps);
  return status(deps);
}

async function showBadge(deps, paused) {
  await deps.chrome.action.setBadgeText({ text: paused ? PAUSED_BADGE : "" });
}

/**
 * Reads computer.agent-active and groups or ungroups the run's tabs (agent-group.js). Unpaired: no read. An answer that
 * does not come (factory down) leaves the group to its stored ends_at.
 */
export async function pollAgentActive(deps) {
  const s = await load(deps);
  if (s.token === "") return;
  const r = await post(deps, s, AGENT_ACTIVE_PATH, {});
  if (r.status === 200 && r.body && typeof r.body === "object" && "agent_active" in r.body) await applyActive(deps, r.body.agent_active);
  else await expire(deps);
}

/** Runs the alarm's work: a queue's flush, or a list refresh followed by a flush of both queues. */
export async function onAlarm(deps, alarm) {
  if (alarm.name === AGENT_ALARM) {
    await pollAgentActive(deps);
    return;
  }
  if (alarm.name === REFRESH_ALARM) {
    await refreshLists(deps);
    for (const lane of LANES) await flush(deps, lane);
    return;
  }
  const lane = LANES.find((l) => l.alarm === alarm.name);
  if (lane) await flush(deps, lane);
}

/** On browser start or install: the badge follows the stored pause, and a paired extension keeps its refresh alarm. */
export async function restore(deps) {
  const s = await load(deps);
  await showBadge(deps, s.paused);
  if (s.token !== "" && !(await deps.chrome.alarms.get(REFRESH_ALARM))) {
    await deps.chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: REFRESH_MINUTES });
  }
  if (s.token !== "" && !(await deps.chrome.alarms.get(AGENT_ALARM))) {
    await deps.chrome.alarms.create(AGENT_ALARM, { periodInMinutes: AGENT_POLL_MINUTES });
  }
  if (s.token !== "" && !(await deps.chrome.alarms.get(RUN_ALARM))) {
    await deps.chrome.alarms.create(RUN_ALARM, { periodInMinutes: RUN_POLL_MINUTES });
  }
  for (const lane of LANES) if (s[lane.queue].length > 0) await scheduleFlush(deps, lane, FIRST_RETRY_MINUTES, false);
  if (s.token !== "") await trySyncContentScripts(deps);
}
