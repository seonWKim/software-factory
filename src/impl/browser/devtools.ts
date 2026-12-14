// The headless backend's own DevTools driver (design 05-browser): starts the installed Chrome headless on the given
// profile folder, with a minimal environment (chromeEnv), and talks to it over the DevTools protocol with Node's
// built-in WebSocket, in flat sessions on the browser's own connection. No playwright, no new package. The target
// guard (targets.ts) attaches the page and every iframe, worker and popup Chrome starts for it before it runs: each
// request is paused (Fetch domain) and sent only when the site policy allows it, a refused one fails with
// BlockedByClient, and a popup is closed. Form submits are told apart by Page.frameRequestedNavigation, whose reason
// is formSubmissionGet or formSubmissionPost before the navigation's request starts, so a GET form submit counts as a
// write too. Waits poll through the Clock's sleep; the backend's Clock deadline bounds each step.

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { HeadlessLaunch } from "./headless.js";
import { type Send, TargetGuard } from "./targets.js";

/** Chrome's or Chromium's app bundle in /Applications, with or without a vendor word before it. */
const MAC_APP = /^(\S+ )?Chrom(e|ium)\.app$/;
/** Chrome's or Chromium's binary on PATH, with or without a vendor prefix or a channel suffix. */
const ON_PATH = /^([a-z]+-)?chrom(e|ium)(-stable|-browser)?$/;
/** How often the driver looks again for Chrome's DevTools port and for a page's load. */
const POLL_MS = 100;
/** The worker's locale variables Chrome keeps; LANG falls back to this when the worker has none. */
const LOCALE_KEYS = ["LANG", "LC_ALL"] as const;
const DEFAULT_LANG = "en_US.UTF-8";

function firstIn(dir: string, match: RegExp): string | null {
  try {
    return readdirSync(dir).find((n) => match.test(n)) ?? null;
  } catch {
    return null;
  }
}

/** The installed Chrome or Chromium binary (CHROME_PATH first), or null when none is found. */
export function findChrome(): string | null {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const app = firstIn("/Applications", MAC_APP);
  if (app) return join("/Applications", app, "Contents/MacOS", app.replace(/\.app$/, ""));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const name = dir === "" ? null : firstIn(dir, ON_PATH);
    if (name) return join(dir, name);
  }
  return null;
}

/**
 * Chrome's whole environment: PATH, HOME and TMPDIR inside the temporary profile, and the locale. No other variable
 * of the worker's (a token, a key, a proxy setting) reaches Chrome.
 */
export function chromeEnv(profile_dir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: env.PATH ?? "/usr/bin:/bin", HOME: profile_dir, TMPDIR: join(profile_dir, "tmp") };
  for (const key of LOCALE_KEYS) if (env[key]) out[key] = env[key];
  out.LANG ??= DEFAULT_LANG;
  return out;
}

/** The arguments Chrome starts with: headless, on `profile_dir`, a DevTools port of its choosing, nothing extra. */
export function chromeArgs(profile_dir: string): string[] {
  return [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile_dir}`, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--mute-audio",
    "--use-mock-keychain", "--password-store=basic", "about:blank",
  ];
}

interface Message { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } }

/** One DevTools WebSocket in flat mode: send(method, params, session) and every event, with its session, to `on`. */
async function connect(url: string, on: (method: string, params: Record<string, unknown>, sessionId?: string) => void) {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("Browser: could not connect to Chrome's DevTools"));
  });
  let seq = 0;
  const pending = new Map<number, { resolve(r: Record<string, unknown>): void; reject(e: Error): void }>();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data)) as Message;
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(`Browser: ${msg.error.message}`));
      else p?.resolve(msg.result ?? {});
    } else if (msg.method) on(msg.method, msg.params ?? {}, msg.sessionId);
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.reject(new Error("Browser: Chrome closed the connection"));
    pending.clear();
  };
  const send: Send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  return { send, close: () => ws.close() };
}

/** Kills Chrome and its helpers: it runs in its own process group. */
function kill(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return;
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    proc.kill("SIGKILL");
  }
}

/** Starts headless Chrome on `profile_dir` and drives its first page; `signal` aborting kills it. */
export const devtoolsLaunch: HeadlessLaunch = async ({ profile_dir, allow, policy, sleep, signal }) => {
  const bin = findChrome();
  if (bin === null) throw new Error("Browser: no Chrome or Chromium is installed (set CHROME_PATH)");
  const env = chromeEnv(profile_dir);
  mkdirSync(env.TMPDIR!, { recursive: true });
  const proc = spawn(bin, chromeArgs(profile_dir), { stdio: "ignore", detached: true, env });
  const exited = new Promise<void>((r) => {
    proc.once("close", () => r());
    proc.once("error", () => r());
  });
  signal.addEventListener("abort", () => kill(proc), { once: true });
  const gone = () => signal.aborted || proc.exitCode !== null || proc.signalCode !== null;
  try {
    let active: string[] = [];
    while (!(Number(active[0]) > 0 && active[1])) {
      if (gone()) throw new Error("Browser: Chrome exited before opening its DevTools port");
      active = (await readFile(join(profile_dir, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n");
      if (!(Number(active[0]) > 0 && active[1])) await sleep(POLL_MS);
    }
    const statuses = new Map<string, number>(); // the document's last response status, by loader (redirects keep it)
    let loaded = false;
    let browser: Send | null = null;
    const guard = new TargetGuard((m, p, s) => browser!(m, p, s), allow, policy);
    const cdp = await connect(`ws://127.0.0.1:${active[0]}${active[1]}`, (method, p, sessionId) => {
      guard.on(method, p, sessionId);
      if (sessionId === undefined || sessionId !== guard.main) return;
      if (method === "Network.responseReceived" && p.type === "Document") statuses.set(String(p.loaderId), Number((p.response as { status?: number }).status));
      else if (method === "Page.loadEventFired" || method === "Page.domContentEventFired") loaded = true;
    });
    browser = cdp.send;
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos?: { targetId: string; type: string }[] };
    const tab = targetInfos?.find((t) => t.type === "page");
    if (!tab) throw new Error("Browser: Chrome has no page");
    const main = await guard.start(tab.targetId);
    const send = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, main);
    await send("Runtime.enable");
    const refused = () => {
      if (guard.refusal !== null) throw new Error(guard.refusal);
    };
    const evaluate = async (expression: string) => {
      refused();
      return (await send("Runtime.evaluate", { expression, returnByValue: true })).result as { value?: unknown };
    };
    return {
      async goto(url) {
        loaded = false;
        const nav = await send("Page.navigate", { url });
        if (typeof nav.errorText === "string" && nav.errorText !== "") throw new Error(`Browser: ${url} did not load (${nav.errorText})`);
        while (!loaded) {
          refused();
          if (gone()) throw new Error("Browser: Chrome exited");
          await sleep(POLL_MS);
        }
        return { url: String((await evaluate("location.href")).value ?? url), status: statuses.get(String(nav.loaderId)) || null };
      },
      text: async () => String((await evaluate("document.body ? document.body.innerText : ''")).value ?? ""),
      async screenshot(path) {
        refused();
        const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        await writeFile(path, Buffer.from(String(shot.data), "base64"));
      },
      async close() {
        await cdp.send("Browser.close").catch(() => undefined);
        cdp.close();
        kill(proc);
        await exited;
      },
    };
  } catch (err) {
    kill(proc);
    await exited;
    throw err;
  }
};
