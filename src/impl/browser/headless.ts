// The headless BrowserBackend (design 05-browser): each page opens in a fresh profile made under the run folder and
// removed when the page closes, so no cookie, cache or login outlives the run. Screenshots are saved only inside the
// run folder. Every wait (launch, load, read, screenshot) is cut off by the injected Clock, so tests fake time. The
// browser itself sits behind HeadlessLaunch: devtoolsLaunch (devtools.ts) is the own DevTools driver; a test passes a fake.

import { lookup } from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { BrowserBackend, BrowserPage, BrowserRequest, SitePolicy } from "../../interfaces/browser.js";
import type { Contexts } from "../../plugin-api.js";
import { devtoolsLaunch } from "./devtools.js";

/** The Clock the plugin is built with (Contexts.browser). */
type Clock = Contexts["browser"]["clock"];

/** One launched browser on one profile folder, plain values only. */
export interface HeadlessDriver {
  goto(url: string): Promise<{ url: string; status: number | null }>;
  text(): Promise<string>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts a browser on `profile_dir` that sends only the requests `allow` lets through. It waits only through `sleep`
 * (the Clock's), and stops the browser when `signal` aborts: on close, or when a step runs out of time.
 */
export type HeadlessLaunch = (o: {
  profile_dir: string;
  allow(request: BrowserRequest): Promise<boolean>;
  policy: SitePolicy;
  sleep(ms: number): Promise<void>;
  signal: AbortSignal;
}) => Promise<HeadlessDriver>;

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

/** The system resolver's addresses for `host`, as Chrome would reach it. */
async function systemLookup(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

export function headlessBackend(deps: { clock: Clock; launch?: HeadlessLaunch; lookup?: (host: string) => Promise<string[]>; step_ms?: number }): BrowserBackend {
  const launch = deps.launch ?? devtoolsLaunch;
  const ms = deps.step_ms ?? HEADLESS_STEP_MS;
  const step = <T>(what: string, work: Promise<T>) => withDeadline(deps.clock, ms, what, work);
  return {
    resolve: (host) => step(`resolving ${host}`, (deps.lookup ?? systemLookup)(host)).catch(() => []),
    async open({ url, run_dir, allow, policy }): Promise<BrowserPage> {
      const profile_dir = await mkdtemp(join(run_dir, PROFILE_PREFIX));
      const stop = new AbortController();
      let driver: HeadlessDriver | null = null;
      let closed: Promise<void> | null = null;
      const close = () => {
        closed ??= (async () => {
          await driver?.close().catch(() => undefined);
          stop.abort(); // a browser still starting (its step ran out of time) is stopped here
          await rm(profile_dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        })();
        return closed;
      };
      try {
        driver = await step("starting the browser", launch({ profile_dir, allow, policy, sleep: (t) => deps.clock.sleep(t, stop.signal), signal: stop.signal }));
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
