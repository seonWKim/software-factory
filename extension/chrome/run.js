// The runner (design 09-my-day): while the service worker is awake it polls the claim route every 10 seconds, and runs
// each claimed run in a new tab of its own, never in incognito and never in a tab of the owner's: it never reuses,
// closes or navigates a tab it did not open. A step on another host than the run's tab shows is checked for access and
// then loaded in the run's own tab (`tabs.update`, only ever on the tab it created). Each click or submit step finds its control in the page with
// getByRole(role, { name }) (steps.js, injected into the run's tab), waits at most 10 seconds for a navigation or for the
// network to go idle, and posts its result. A run stops with a reason when the owner paused the extension, when the
// extension has no access to the page's host, or when a control is not found. `deps` is `{ chrome, fetch, now, sleep }`.

import { webPage } from "./filter.js";
import { RUN_ALARM, claimRun, finishRun, isPaused, postScreenshot, postStepResult } from "./sync.js";

/** How often the worker asks for a confirmed run while it is awake. */
export const POLL_MS = 10_000;
/** The longest a step waits for a navigation or for the network to go idle. */
export const STEP_LIMIT_MS = 10_000;
/** How long the page's finished requests must stay the same to count as network idle. */
const QUIET_MS = 500;
/** The script the runner injects into its own tab; it defines getByRole and the step runner (`mydaySteps.run`). */
export const STEP_FILE = "steps.js";
const PAUSED = "paused";
const NOT_GRANTED = "host not granted";

// One run at a time in this worker; the claim route hands each run out once, so another worker never gets it twice.
let running = false;

/** Polls once now and then every 10 seconds while the worker is awake; `every` is setInterval, a fake in tests. */
export function startPolling(deps, every = setInterval) {
  void poll(deps);
  return every(() => void poll(deps), POLL_MS);
}

/** The run alarm wakes a sleeping worker: one claim poll. Any other alarm is ignored. */
export async function onRunAlarm(deps, alarm) {
  if (alarm.name === RUN_ALARM) await poll(deps);
}

/** Claims the next run and runs it, unless one is running in this worker. Answers the finish, or null for no run. */
export async function poll(deps) {
  if (running) return null;
  running = true;
  try {
    const run = await claimRun(deps);
    return run === null ? null : await runClaimed(deps, run);
  } catch {
    return null;
  } finally {
    running = false;
  }
}

/** Whether the extension has access to the page `url`'s host (always false for a page that is not http or https). */
async function hostGranted(deps, url) {
  const page = webPage(url);
  return page !== null && deps.chrome.permissions.contains({ origins: [`${page.protocol}//${page.hostname}/*`] });
}

/** Why the run must stop before running a step on `url`, or null: paused first, then a host without access. */
async function stopReason(deps, url) {
  if (await isPaused(deps)) return PAUSED;
  if (!(await hostGranted(deps, url))) return `${NOT_GRANTED}: ${webPage(url)?.hostname ?? String(url)}`;
  return null;
}

/**
 * Runs the claimed `run` ({ id, steps: [{ action, role, name, url }] }): opens a new tab on the first step's page, runs
 * each step in it and posts each result, then finishes the run done, or failed with the reason of the step it stopped
 * at. An error once the run is claimed (the owner closed its tab, say) fails the step it happened at, so a claimed run
 * always finishes. The tab is left open for the owner to see. Answers `{ status, reason }`.
 */
async function runClaimed(deps, run) {
  const at = { index: 0 };
  const fail = async (reason) => {
    await postStepResult(deps, run.id, at.index + 1, { ok: false, reason });
    return finish(deps, run.id, "failed", reason);
  };
  try {
    return await runSteps(deps, run, at, fail);
  } catch (err) {
    return fail(`${ERROR}: ${String(err?.message ?? err).slice(0, MAX_ERROR)}`);
  }
}

const ERROR = "the run stopped on an error";
const MAX_ERROR = 200;

async function runSteps(deps, run, at, fail) {
  const steps = run.steps;
  if (steps.length === 0) return finish(deps, run.id, "done", NO_REASON);
  const before = await stopReason(deps, steps[0].url);
  if (before !== null) return fail(before);
  const tab = await deps.chrome.tabs.create({ url: steps[0].url, active: false });
  if (tab.incognito === true) return fail("incognito");
  await loaded(deps, tab.id);
  for (const [index, step] of steps.entries()) {
    at.index = index;
    const reason = await stopReason(deps, step.url);
    if (reason !== null) return fail(reason);
    if (webPage(step.url)?.host !== webPage(await urlOf(deps, tab.id))?.host) await navigateTo(deps, tab.id, step.url);
    const nav = navigation(deps, tab.id);
    try {
      const result = await runStep(deps, tab.id, step, valueOf(run, index + 1));
      if (!result.ok) return fail(result.reason);
      await settled(deps, tab.id, nav);
    } finally {
      nav.stop();
    }
    await postStepResult(deps, run.id, index + 1, { ok: true, url: await urlOf(deps, tab.id) });
  }
  await screenshot(deps, run.id, tab);
  return finish(deps, run.id, "done", NO_REASON);
}

/**
 * Posts the run tab's one screenshot (a JPEG data URL, quality 60). captureVisibleTab captures the window's visible tab,
 * so the run's own tab is made the active one first (it was opened in the background); no other tab is touched. A capture
 * that fails does not fail a run whose steps all succeeded.
 */
async function screenshot(deps, id, tab) {
  const tabId = tab.id;
  try {
    await deps.chrome.tabs.update(tabId, { active: true });
    await postScreenshot(deps, id, await deps.chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 60 }));
  } catch {
    // The run is done; a missing screenshot is not a failed step.
  }
}

/** A run that finishes done has no reason; the finish route takes a string, so it is empty. */
const NO_REASON = "";

async function finish(deps, id, status, reason) {
  await finishRun(deps, id, status, reason);
  return { status, reason };
}

async function urlOf(deps, tabId) {
  return (await deps.chrome.tabs.get(tabId)).url ?? "";
}

/** Injects steps.js into the run's tab and runs the step there: `{ ok }` or `{ ok: false, reason }`. */
function valueOf(run, number) {
  return (run.values ?? []).find((v) => v.step === number)?.value;
}

async function runStep(deps, tabId, step, value) {
  try {
    await deps.chrome.scripting.executeScript({ target: { tabId }, files: [STEP_FILE] });
    const [answer] = await deps.chrome.scripting.executeScript({
      target: { tabId }, func: (s) => globalThis.mydaySteps.run(document, s), args: [{ action: step.action, role: step.role, name: step.name, value }],
    });
    return answer?.result ?? { ok: false, reason: "the page gave no answer" };
  } catch {
    return { ok: false, reason: "the page could not run the step" };
  }
}

/**
 * Watches the run's tab for a navigation: `started()` once it begins loading, `done` once it has loaded after that.
 * `begun` counts a load already in progress (the new tab's first page).
 */
function navigation(deps, tabId, begun = false) {
  let started = begun;
  let resolve;
  const done = new Promise((r) => {
    resolve = r;
  });
  const listener = (id, change) => {
    if (id !== tabId) return;
    if (change.status === "loading") started = true;
    if (change.status === "complete" && started) resolve();
  };
  deps.chrome.tabs.onUpdated.addListener(listener);
  return { started: () => started, done, stop: () => deps.chrome.tabs.onUpdated.removeListener(listener) };
}

/** Waits, at most 10 seconds, for the new tab's first page to load. */
async function loaded(deps, tabId) {
  const nav = navigation(deps, tabId, true);
  try {
    if ((await deps.chrome.tabs.get(tabId)).status === "complete") return;
    await Promise.race([nav.done, deps.sleep(STEP_LIMIT_MS)]);
  } finally {
    nav.stop();
  }
}

/** Navigates the run's own tab to a step on another host, and waits at most 10 seconds for it to load. */
async function navigateTo(deps, tabId, url) {
  const nav = navigation(deps, tabId);
  try {
    await deps.chrome.tabs.update(tabId, { url });
    await Promise.race([nav.done, deps.sleep(STEP_LIMIT_MS)]);
  } finally {
    nav.stop();
  }
}

/**
 * Waits, at most 10 seconds, for the step's navigation to load or, when it started none, for the page's network to go
 * idle. A page that unloads while it is checked is a navigation.
 */
async function settled(deps, tabId, nav) {
  const idle = deps.chrome.scripting
    .executeScript({
      target: { tabId },
      func: (quiet, limit) =>
        globalThis.mydaySteps.waitIdle(
          { count: () => performance.getEntriesByType("resource").length, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now() },
          quiet, limit,
        ),
      args: [QUIET_MS, STEP_LIMIT_MS],
    })
    .then(() => (nav.started() ? nav.done : undefined), () => nav.done);
  await Promise.race([nav.done, idle, deps.sleep(STEP_LIMIT_MS)]);
}
