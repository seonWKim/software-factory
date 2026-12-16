// A headless Chrome driven over the DevTools protocol with Node's built-in WebSocket: no Playwright, no new
// dependency. Finds the system Chrome (macOS app, or google-chrome / chromium on PATH as on CI's ubuntu runners;
// CHROME_PATH overrides), starts it with a throwaway profile and talks to one page target.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CONSOLE_EVENTS, ConsoleLog } from "./console.mjs";

const MAC_APPS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const ON_PATH = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

/** The media feature that turns motion off, so a page is measured or shot as it settles, never half way through opening. */
export const STILL = { name: "prefers-reduced-motion", value: "reduce" };

/** The Chrome binary to run, or null when none is installed. */
export function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of MAC_APPS) if (existsSync(p)) return p;
  for (const name of ON_PATH) {
    const r = spawnSync("which", [name], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A cold Chrome on a fresh CI runner can take well over 10s to open its DevTools port, and now and then one
// never does; a slow start waits, a stuck one is killed and Chrome is started again with a fresh profile.
const PORT_TIMEOUT_MS = process.env.CI ? 30_000 : 15_000;
const LAUNCH_ATTEMPTS = 3;
const STDERR_TAIL_LINES = 20;
// How long one DevTools step may take before the tab is woken, and then again before the check fails. A step takes
// under a second, and a page's PREPARE script at most about 10s, so a minute leaves room for a Mac at load 50.
const STEP_MS = 60_000;
const PROFILE_PREFIX = "sf-responsive-chrome-";

class Late extends Error {}

/** Chrome, or the tab in it, died: nothing more can be asked of this Page. */
export class Gone extends Error {}

/** `promise`, or after `ms` an error saying that `what` did not answer. */
export async function limit(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Late(`${what} did not answer within ${ms / 1000}s`)), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The Chromes this process started and has not closed: proc -> profile. */
const running = new Map();

/** Ends them and removes their profiles; synchronous, for the process's own exit. */
function reap() {
  for (const [proc, profile] of running) {
    killGroup(proc, "SIGKILL");
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Chrome's last writes: a temp folder stays, no process does
    }
  }
}

let reaping = false;
/** From the first launch on, Chrome (its own process group) ends with this process: on its exit, SIGTERM, SIGINT or SIGHUP. */
function reapOnExit() {
  if (reaping) return;
  reaping = true;
  process.on("exit", reap);
  for (const [signal, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]]) process.on(signal, () => process.exit(128 + number));
}

/**
 * The Chromes a SIGKILLed check left, from `ps -axo pid=,ppid=,command=`: a main process (no --type) whose parent is
 * pid 1 and whose profile is a PROFILE_PREFIX folder. A running check's Chrome has that check as its parent.
 */
export function orphans(ps) {
  return ps.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+1\s+(.*)$/.exec(line);
    const profile = m && !/\s--type=/.test(m[2]) && new RegExp(`\\s--user-data-dir=(/\\S*/${PROFILE_PREFIX}[A-Za-z0-9]{6})(?=\\s|$)`).exec(m[2]);
    return profile ? [{ pid: Number(m[1]), profile: profile[1] }] : [];
  });
}

async function endOrphans() {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
  for (const { pid, profile } of orphans(ps.stdout ?? "")) {
    try {
      process.kill(-pid, "SIGKILL"); // Chrome leads its own process group (spawned detached)
    } catch {
      continue; // gone already
    }
    console.warn(`check:responsive: warning: ended Chrome ${pid}, left by a check that was killed`);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** Where macOS writes crash reports. */
export const DIAGNOSTIC_REPORTS = join(homedir(), "Library", "Logs", "DiagnosticReports");

/** The newest `Google Chrome*.ips` or `.crash` file in `dir` written at or after `since` (ms), or null. */
export async function newestChromeCrashReport(dir, since) {
  let best = null;
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/^Google Chrome.*\.(ips|crash)$/.test(name)) continue;
    const path = join(dir, name);
    const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: 0 }));
    if (mtimeMs >= since && (!best || mtimeMs > best.mtimeMs)) best = { path, mtimeMs };
  }
  return best?.path ?? null;
}

/**
 * Starts headless Chrome and returns a Page on a fresh tab, plus close(). Tries up to LAUNCH_ATTEMPTS times.
 * `reports` is the folder searched for a crash report when Chrome exits on a signal.
 * `mouse: false` runs it as on a machine with no mouse (GitHub's runners): no pointer, and (hover: hover) never matches.
 */
export async function launch(binary, { mouse = true, reports = DIAGNOSTIC_REPORTS } = {}) {
  reapOnExit();
  await endOrphans();
  const failures = [];
  for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt++) {
    try {
      return await launchOnce(binary, mouse, reports);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      failures.push(`attempt ${attempt}: ${reason}`);
      if (attempt < LAUNCH_ATTEMPTS) console.warn(`check:responsive: warning: Chrome launch attempt ${attempt} failed, retrying with a fresh profile: ${reason.split("\n")[0]}`);
    }
  }
  throw new Error(`Chrome did not start after ${LAUNCH_ATTEMPTS} attempts (${binary}):\n${failures.join("\n")}`);
}

/** One launch with its own profile; on any failure Chrome's process group and profile are removed before it throws. */
async function launchOnce(binary, mouse, reports) {
  // A second early: Linux stamps files from a coarse clock that can lag Date.now(), and an older report is a minute off.
  const attemptStart = Date.now() - 1000;
  const profile = await mkdtemp(join(tmpdir(), PROFILE_PREFIX));
  const proc = spawn(
    binary,
    [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
      "--no-default-browser-check", "--disable-gpu", "--hide-scrollbars", "--mute-audio",
      "--disable-background-networking", "--disable-extensions", "--force-color-profile=srgb",
      // macOS calls a window behind others, or on a screen that is off, occluded, and its page stops drawing: the first
      // flag counts it as visible, the second keeps its timers on time. Page.connect's focus emulation covers the rest.
      "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
      // Blink's own values: 1 is "none" for a pointer and for hover.
      ...(mouse ? [] : ["--blink-settings=primaryPointerType=1,availablePointerTypes=1,primaryHoverType=1,availableHoverTypes=1"]),
      // CI runners start Chrome as root in a container-like VM, where the setuid sandbox is unavailable.
      ...(process.getuid?.() === 0 || process.env.CI ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    // Its own process group, so close() can kill the helper processes with it.
    { stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  running.set(proc, profile);
  let stderr = "";
  let spawnError = null;
  proc.on("error", (e) => (spawnError = e)); // e.g. ENOENT: without a listener it would crash the check
  proc.stderr.on("data", (d) => (stderr = (stderr + d).slice(-16_000)));
  const exited = new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once("close", r)));
  const status = () => spawnError ? `could not start: ${spawnError.message}`
    : proc.exitCode !== null ? `exited with code ${proc.exitCode}`
    : proc.signalCode !== null ? `exited on signal ${proc.signalCode}`
    : "was still running (killed)";
  const why = (headline, status) => {
    const lines = stderr.trimEnd().split("\n").slice(-STDERR_TAIL_LINES);
    const tail = lines.join("") === "" ? "(no stderr output)" : lines.map((l) => `    ${l}`).join("\n");
    return `${headline}; Chrome ${status}; last ${STDERR_TAIL_LINES} lines of its stderr:\n${tail}`;
  };
  try {
    const started = Date.now();
    const port = await devtoolsPort(proc, profile, () => stderr, () => spawnError);
    if (port === null) throw new Error(`Chrome did not open its DevTools port (waited ${((Date.now() - started) / 1000).toFixed(1)}s of ${PORT_TIMEOUT_MS / 1000}s)`);
    const { webSocketDebuggerUrl: browserUrl } = await json(port, "version");
    const targets = await json(port, "list");
    const tab = targets.find((t) => t.type === "page");
    if (!tab) throw new Error(`Chrome opened port ${port} but has no page target`);
    const page = await Page.connect(tab.webSocketDebuggerUrl);
    return {
      page,
      /** Closes Chrome and waits for it to exit before removing its profile; a cleanup failure only warns. */
      async close() {
        page.close();
        // Browser.close lets Chrome stop its helper processes and flush the profile; killing only the main
        // process leaves them writing into Default/ while it is removed (ENOTEMPTY on CI).
        await limit(closeBrowser(browserUrl), 10_000, "Browser.close").catch(() => {});
        await stop(proc, exited, profile, 5_000);
      },
    };
  } catch (e) {
    const state = status(); // before stop() kills it: a hung Chrome and a crashed one need different fixes
    await stop(proc, exited, profile, 0);
    let crash = "";
    if (state.startsWith("exited on signal")) {
      const report = await newestChromeCrashReport(reports, attemptStart);
      crash = report ? `; crash report: ${report}` : `; no Chrome crash report found in ${reports}`;
    }
    throw new Error(why(e instanceof Error ? e.message : String(e), state + crash));
  }
}

/** One of the DevTools port's JSON pages. */
const json = async (port, path) => (await fetch(`http://127.0.0.1:${port}/json/${path}`, { signal: AbortSignal.timeout(STEP_MS) })).json();

/**
 * The DevTools port, from whichever comes first: the "DevTools listening on ws://127.0.0.1:<port>/..." line on
 * stderr or the DevToolsActivePort file in the profile. Null when Chrome exits or PORT_TIMEOUT_MS passes first.
 */
async function devtoolsPort(proc, profile, stderr, spawnError) {
  const deadline = Date.now() + PORT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const m = /DevTools listening on ws:\/\/[^:\s]+:(\d+)\//.exec(stderr());
    if (m) return Number(m[1]);
    try {
      const port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
      if (port > 0) return port;
    } catch {
      // not written yet
    }
    if (spawnError() || proc.exitCode !== null || proc.signalCode !== null) return null;
    await sleep(100);
  }
  return null;
}

/** Waits up to `grace_ms` for Chrome to exit, then kills its process group, then removes its profile. */
async function stop(proc, exited, profile, grace_ms) {
  if (proc.pid !== undefined && !(await within(exited, grace_ms))) {
    killGroup(proc, "SIGKILL");
    await within(exited, 5_000);
  }
  running.delete(proc);
  try {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.warn(`check:responsive: warning: could not remove Chrome's profile ${profile}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Sends Browser.close on the browser target and waits for its reply (or the socket closing), at most 5s. */
async function closeBrowser(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`could not connect to ${url}`));
  });
  const done = new Promise((r) => {
    ws.onmessage = r;
    ws.onclose = r;
    ws.onerror = r;
  });
  ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
  await within(done, 5_000);
  ws.close();
}

/** Kills Chrome and its helpers: it runs in its own process group (spawned detached). */
function killGroup(proc, signal) {
  try {
    process.kill(-proc.pid, signal);
  } catch {
    proc.kill(signal);
  }
}

/** True when `promise` settles within `ms`. */
const within = (promise, ms) => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

/**
 * One page target: send(method, params), events by name, and the waits the check needs. No wait is endless: a step that
 * has no answer after `step_ms` wakes the tab and gets the same time once more, then fails naming `where`.
 */
export class Page {
  /** What is being looked at (a page, size and theme), for the message of a step that does not answer. */
  where = "about:blank";
  #step_ms;
  #ws;
  /** Rejects once Chrome closed the connection or the tab crashed; every wait is raced with it. */
  #gone;
  #seq = 0;
  #pending = new Map();
  #listeners = new Map();
  #inflight = new Map(); // requestId -> loaderId of the document that sent it
  #lastNetwork = Date.now();
  #loader = null;
  #console = new ConsoleLog();

  static async connect(url) {
    const ws = new WebSocket(url);
    const open = new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`could not connect to ${url}`));
    });
    await limit(open, STEP_MS, url);
    const page = new Page(ws);
    // A tab behind another one is "hidden" and draws no frame, so a requestAnimationFrame never runs (2026-12-13). With
    // focus emulation it counts as shown and focused whatever is over it.
    await Promise.all([page.send("Emulation.setFocusEmulationEnabled", { enabled: true }), page.send("Page.enable"), page.send("Inspector.enable"), page.send("Runtime.enable"), page.send("Network.enable"), page.send("Log.enable")]);
    return page;
  }

  constructor(ws, { step_ms = STEP_MS } = {}) {
    this.#ws = ws;
    this.#step_ms = step_ms;
    this.#gone = new Promise((_, reject) => {
      ws.onclose = () => reject(new Gone("Chrome closed the connection"));
      this.on("Inspector.targetCrashed", () => reject(new Gone("the tab crashed")));
    });
    this.#gone.catch(() => {}); // with nothing waiting, its end is no error
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p?.resolve(msg.result);
        return;
      }
      for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params);
    };
    // Network idle: no request of the current document in flight for a while (the app polls every few seconds,
    // so never "none ever"). Requests of a document navigated away from may never report loadingFinished or
    // loadingFailed, and counting them would hold every later wait at its cap; a wait that hits it warns.
    this.on("Network.requestWillBeSent", (p) => {
      this.#inflight.set(p.requestId, p.loaderId);
      if (p.loaderId === this.#loader) this.#lastNetwork = Date.now();
    });
    const done = (p) => (this.#inflight.delete(p.requestId), (this.#lastNetwork = Date.now()));
    this.on("Network.loadingFinished", done);
    this.on("Network.loadingFailed", done);
    // Console errors and failed requests, per page load: goto() starts a fresh record, takeConsole() reads it.
    for (const event of CONSOLE_EVENTS) this.on(event, (p) => this.#console.record(event, p));
  }

  /** Console errors and failed requests recorded since the last goto() or takeConsole(), one line each. */
  takeConsole() {
    return this.#console.take();
  }

  send(method, params = {}) {
    return this.#answered(this.#post(method, params), method);
  }

  #post(method, params) {
    const id = ++this.#seq;
    this.#ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject, method }));
  }

  /**
   * `step`'s answer within the limit. The step is not sent a second time: a hidden tab goes on with it once it is woken,
   * and a script that clicks must not run twice.
   */
  async #answered(answer, what) {
    const where = this.where;
    const step = Promise.race([answer, this.#gone.catch((e) => Promise.reject(new Gone(`${where}: ${e.message} during ${what}`)))]);
    try {
      return await limit(step, this.#step_ms, what);
    } catch (e) {
      if (!(e instanceof Late)) throw e;
      console.warn(`check:responsive: warning: ${where}: ${e.message}; waking the tab and waiting once more`);
    }
    this.#wake();
    try {
      return await limit(step, this.#step_ms, what);
    } catch (e) {
      throw e instanceof Late ? new Error(`${where}: ${e.message} again after the tab was woken`) : e;
    }
  }

  /** Brings the tab to the front, focused and running. Nothing waits for the answers: a stuck tab may not give any. */
  #wake() {
    for (const [method, params] of [["Page.bringToFront", {}], ["Page.setWebLifecycleState", { state: "active" }], ["Emulation.setFocusEmulationEnabled", { enabled: true }]]) {
      this.#post(method, params).catch(() => {});
    }
  }

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, []);
    this.#listeners.get(event).push(fn);
  }

  /** The next `event`'s params. */
  once(event) {
    return new Promise((resolve) => {
      const fn = (p) => {
        const list = this.#listeners.get(event);
        list.splice(list.indexOf(fn), 1);
        resolve(p);
      };
      this.on(event, fn);
    });
  }

  /** Evaluates `expression` in the page and returns its (awaited) value. */
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }

  /** Waits until the page has drawn twice, so what is measured or shot next is laid out. */
  async frames() {
    await this.#awake();
    await this.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  }

  /** Wakes a tab that says it is hidden, at once: its frames would only come after the step's limit. */
  async #awake() {
    if ((await this.eval("document.visibilityState")) !== "hidden") return;
    console.warn(`check:responsive: warning: ${this.where}: the tab was hidden; waking it`);
    this.#wake();
  }

  /** Navigates and waits for the load event, then for the network to stay idle for `idle_ms` (at most `max_ms`). */
  async goto(url, { idle_ms = 400, max_ms = 3_000 } = {}) {
    const loaded = this.once("Page.loadEventFired");
    this.#inflight.clear();
    this.#console.take();
    const { loaderId, errorText } = await this.send("Page.navigate", { url });
    if (errorText) throw new Error(`navigating to ${url}: ${errorText}`);
    this.#loader = loaderId;
    await this.#answered(loaded, `the load of ${url}`);
    await this.#awake();
    await this.idle({ idle_ms, max_ms });
  }

  async idle({ idle_ms = 400, max_ms = 3_000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < max_ms) {
      if (this.#busy() === 0 && Date.now() - this.#lastNetwork >= idle_ms) return;
      await sleep(50);
    }
    console.warn(`check:responsive: warning: the network did not go idle within ${max_ms}ms (${this.#busy()} request(s) in flight)`);
  }

  /** Requests of the current document still in flight. */
  #busy() {
    let n = 0;
    for (const loader of this.#inflight.values()) if (loader === this.#loader) n++;
    return n;
  }

  close() {
    this.#ws.close();
  }
}
