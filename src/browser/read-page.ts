// One page read through the selected browser backend (design 05-browser): the Browser tool's and browser.read's. Routing
// and the site policy (routing.ts) run first; the page is always closed, so its profile is removed, whatever happens.

import { isAbsolute, relative, resolve } from "node:path";
import type { BrowserBackend } from "../interfaces/browser.js";
import { type Site, requestRefusal, routeUrl } from "./routing.js";

/** The selected backend and the `browser.allow` hosts. */
export interface BrowserSetup {
  backend: BrowserBackend;
  allow: readonly string[];
}

export interface PageRead {
  url: string;
  status: number | null;
  site: Site;
  text: string;
  /** Where the screenshot was saved, relative to the run folder; null when none was asked for. */
  screenshot: string | null;
}

/** `name` resolved inside `run_dir`, or null when it would leave it (an absolute path, `..`, the folder itself). */
export function insideRunDir(run_dir: string, name: string): string | null {
  const path = resolve(run_dir, name);
  const rel = relative(run_dir, path);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : path;
}

/** What one page read asks for: the URL, the run folder, and a screenshot file inside it, if any. */
export interface PageAsk {
  url: string;
  run_dir: string;
  screenshot?: string | undefined;
}

/** Opens `url`, reads its text, saves a screenshot when `screenshot` names a file in the run folder, and closes it. */
export async function readPage(setup: BrowserSetup, ask: PageAsk): Promise<PageRead | { refused: string }> {
  const route = routeUrl(ask.url, setup.allow);
  if ("refused" in route) return route;
  const shot = ask.screenshot === undefined ? null : insideRunDir(ask.run_dir, ask.screenshot);
  if (ask.screenshot !== undefined && shot === null) return { refused: "Browser: a screenshot is saved only inside the run folder" };
  const page = await setup.backend.open({ url: ask.url, run_dir: ask.run_dir, allow: (r) => requestRefusal(r, setup.allow) === null });
  try {
    const text = await page.text();
    if (shot !== null) await page.screenshot(shot);
    return { url: page.url, status: page.status, site: route.site, text, screenshot: shot === null ? null : relative(ask.run_dir, shot) };
  } finally {
    await page.close();
  }
}
