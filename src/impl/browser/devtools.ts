// The headless backend's own DevTools driver (design 05-browser): starts the installed Chrome headless on the given
// profile folder and talks to its one page over the DevTools protocol with Node's built-in WebSocket. No playwright,
// no new package. Every request the page makes is paused (Fetch domain) and sent only when the site policy allows it;
// a refused one fails with BlockedByClient. Form submits are told apart by Page.frameRequestedNavigation, whose
// reason is formSubmissionGet or formSubmissionPost before the navigation's request starts, so a GET form submit
// counts as a write too. Waits poll through the Clock's sleep; the backend's Clock deadline bounds each step.

import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { HeadlessLaunch } from "./headless.js";

/** Chrome's or Chromium's app bundle in /Applications, with or without a vendor word before it. */
const MAC_APP = /^(\S+ )?Chrom(e|ium)\.app$/;
/** Chrome's or Chromium's binary on PATH, with or without a vendor prefix or a channel suffix. */
const ON_PATH = /^([a-z]+-)?chrom(e|ium)(-stable|-browser)?$/;
/** How often the driver looks again for Chrome's DevTools port and for a page's load. */
const POLL_MS = 100;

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
 * Which navigations are form submits: `requested` records a frame's requested navigation (Page.frameRequestedNavigation),
 * and `take` says, once, whether the document request for `url` came from a form submit. URLs compare without fragment.
 */
export class FormSubmits {
  private readonly pending = new Set<string>();
  private static key(url: string): string {
    return url.replace(/#.*$/, "");
  }
  requested(reason: string, url: string): void {
    if (reason === "formSubmissionGet" || reason === "formSubmissionPost") this.pending.add(FormSubmits.key(url));
  }
  take(url: string): boolean {
    return this.pending.delete(FormSubmits.key(url));
  }
}

interface Message { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } }

/** One DevTools WebSocket: send(method, params) and every event to `on`. */
async function connect(url: string, on: (method: string, params: Record<string, unknown>) => void) {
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
    } else if (msg.method) on(msg.method, msg.params ?? {});
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.reject(new Error("Browser: Chrome closed the connection"));
    pending.clear();
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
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
export const devtoolsLaunch: HeadlessLaunch = async ({ profile_dir, allow, sleep, signal }) => {
  const bin = findChrome();
  if (bin === null) throw new Error("Browser: no Chrome or Chromium is installed (set CHROME_PATH)");
  const proc = spawn(bin, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile_dir}`, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--mute-audio", "about:blank",
  ], { stdio: "ignore", detached: true });
  const exited = new Promise<void>((r) => {
    proc.once("close", () => r());
    proc.once("error", () => r());
  });
  signal.addEventListener("abort", () => kill(proc), { once: true });
  const gone = () => signal.aborted || proc.exitCode !== null || proc.signalCode !== null;
  try {
    let port = 0;
    while (port === 0) {
      if (gone()) throw new Error("Browser: Chrome exited before opening its DevTools port");
      port = Number((await readFile(join(profile_dir, "DevToolsActivePort"), "utf8").catch(() => "0")).split("\n")[0]) || 0;
      if (port === 0) await sleep(POLL_MS);
    }
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const tab = targets.find((t) => t.type === "page");
    if (!tab) throw new Error("Browser: Chrome has no page");
    const forms = new FormSubmits();
    const statuses = new Map<string, number>(); // the document's last response status, by loader (redirects keep it)
    let loaded = false;
    const cdp = await connect(tab.webSocketDebuggerUrl, (method, p) => {
      if (method === "Page.frameRequestedNavigation") forms.requested(String(p.reason), String(p.url));
      else if (method === "Network.responseReceived" && p.type === "Document") statuses.set(String(p.loaderId), Number((p.response as { status?: number }).status));
      else if (method === "Page.loadEventFired" || method === "Page.domContentEventFired") loaded = true;
      else if (method === "Fetch.requestPaused") {
        const r = p.request as { url: string; method: string };
        const form_submit = p.resourceType === "Document" && forms.take(r.url);
        const ok = allow({ url: r.url, method: r.method, form_submit });
        void cdp.send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", ok ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
      }
    });
    await Promise.all(["Page.enable", "Network.enable", "Runtime.enable"].map((m) => cdp.send(m)));
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    const evaluate = async (expression: string) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true })).result as { value?: unknown };
    return {
      async goto(url) {
        loaded = false;
        const nav = await cdp.send("Page.navigate", { url });
        if (typeof nav.errorText === "string" && nav.errorText !== "") throw new Error(`Browser: ${url} did not load (${nav.errorText})`);
        while (!loaded) {
          if (gone()) throw new Error("Browser: Chrome exited");
          await sleep(POLL_MS);
        }
        return { url: String((await evaluate("location.href")).value ?? url), status: statuses.get(String(nav.loaderId)) || null };
      },
      text: async () => String((await evaluate("document.body ? document.body.innerText : ''")).value ?? ""),
      async screenshot(path) {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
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
