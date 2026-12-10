// The headless BrowserBackend (design 05-browser): each page opens in a fresh profile made under the run folder and
// removed when the page closes, so no cookie, cache or login outlives the run. Screenshots are saved only inside the
// run folder. Every wait (launch, load, read, screenshot) is cut off by the injected Clock, so tests fake time. The
// browser itself sits behind HeadlessLaunch: playwrightLaunch drives playwright-core's Chromium; a test passes a fake.

import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { BrowserBackend, BrowserPage, BrowserRequest } from "../../interfaces/browser.js";
import type { Contexts } from "../../plugin-api.js";

/** The Clock the plugin is built with (Contexts.browser). */
type Clock = Contexts["browser"]["clock"];

/** One launched browser on one profile folder, plain values only. */
export interface HeadlessDriver {
  goto(url: string): Promise<{ url: string; status: number | null }>;
  text(): Promise<string>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

/** Starts a browser on `profile_dir` that sends only the requests `allow` lets through. */
export type HeadlessLaunch = (o: { profile_dir: string; allow(request: BrowserRequest): boolean }) => Promise<HeadlessDriver>;

/** How long each step (launch, load, read, screenshot) may take. */
export const HEADLESS_STEP_MS = 30_000;

/** The profile folder's name prefix inside the run folder. */
export const PROFILE_PREFIX = ".browser-profile-";

/** `work`, or a rejection naming `what` once `ms` of the clock's time pass first. */
async function withDeadline<T>(clock: Clock, ms: number, what: string, work: Promise<T>): Promise<T> {
  const stop = new AbortController();
  const late = clock.sleep(ms, stop.signal).then(() => {
    throw new Error(`Browser: ${what} took longer than ${ms / 1000} s`);
  });
  late.catch(() => undefined);
  try {
    return await Promise.race([work, late]);
  } finally {
    stop.abort();
  }
}

/** playwright-core's Chromium, headless, on a persistent profile; each request passes the site policy first. */
export const playwrightLaunch: HeadlessLaunch = async ({ profile_dir, allow }) => {
  const { chromium } = await import("playwright-core");
  const context = await chromium.launchPersistentContext(profile_dir, { headless: true, acceptDownloads: false });
  await context.route("**/*", (route, request) => {
    const form_submit = request.isNavigationRequest() && request.postData() !== null;
    return allow({ url: request.url(), method: request.method(), form_submit }) ? route.continue() : route.abort("blockedbyclient");
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    goto: async (url) => {
      const res = await page.goto(url, { waitUntil: "domcontentloaded" });
      return { url: page.url(), status: res?.status() ?? null };
    },
    text: () => page.locator("body").innerText(),
    screenshot: async (path) => {
      await page.screenshot({ path, fullPage: true });
    },
    close: () => context.close(),
  };
};

export function headlessBackend(deps: { clock: Clock; launch?: HeadlessLaunch; step_ms?: number }): BrowserBackend {
  const launch = deps.launch ?? playwrightLaunch;
  const ms = deps.step_ms ?? HEADLESS_STEP_MS;
  const step = <T>(what: string, work: Promise<T>) => withDeadline(deps.clock, ms, what, work);
  return {
    async open({ url, run_dir, allow }): Promise<BrowserPage> {
      const profile_dir = await mkdtemp(join(run_dir, PROFILE_PREFIX));
      let driver: HeadlessDriver | null = null;
      let closed: Promise<void> | null = null;
      const close = () => {
        closed ??= (async () => {
          await driver?.close().catch(() => undefined);
          await rm(profile_dir, { recursive: true, force: true });
        })();
        return closed;
      };
      try {
        driver = await step("starting the browser", launch({ profile_dir, allow }));
        const d = driver;
        const loaded = await step(`loading ${url}`, d.goto(url));
        return {
          url: loaded.url,
          status: loaded.status,
          text: () => step("reading the page", d.text()),
          screenshot: async (path) => {
            const rel = relative(run_dir, path);
            if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Browser: a screenshot is saved only inside the run folder");
            await step("the screenshot", d.screenshot(path));
          },
          close,
        };
      } catch (err) {
        await close();
        throw err;
      }
    },
  };
}
