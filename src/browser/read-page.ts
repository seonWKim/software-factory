// One page read through the selected browser backend (design 05-browser): the Browser tool's and browser.read's. Routing,
// the egress scan of the URL and the site policy (routing.ts) run first; the page is always closed, so its profile is
// removed, whatever happens.

import { isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import type { BrowserBackend, BrowserRequest } from "../interfaces/browser.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import { type Site, type SitePolicy, hostOf, requestRefusal, routeUrl, siteOf } from "./routing.js";

/** The selected backend, the egress scanner every requested URL passes, and the site policy. */
export interface BrowserSetup extends SitePolicy {
  backend: BrowserBackend;
  scanner: EgressScanner;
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

/**
 * The site policy for one page read: each request's host is resolved through the backend (once per host) when it is
 * a name off localhost and the allow list, so a name that resolves to a private address is refused as that address.
 */
export function policyOf(setup: BrowserSetup): (request: BrowserRequest) => Promise<string | null> {
  const resolved = new Map<string, Promise<string[]>>();
  const addresses = (raw: string): Promise<string[]> => {
    let host: string;
    try {
      host = hostOf(new URL(raw));
    } catch {
      return Promise.resolve([]);
    }
    if (host === "" || isIP(host) !== 0 || siteOf(host, setup.allow) !== "other") return Promise.resolve([]);
    let found = resolved.get(host);
    if (found === undefined) resolved.set(host, (found = setup.backend.resolve(host).catch(() => [])));
    return found;
  };
  return async (r) => requestRefusal(r, r.page, setup, await addresses(r.url));
}

/** Opens `url`, reads its text, saves a screenshot when `screenshot` names a file in the run folder, and closes it. */
export async function readPage(setup: BrowserSetup, ask: PageAsk): Promise<PageRead | { refused: string }> {
  const route = routeUrl(ask.url, setup.allow);
  if ("refused" in route) return route;
  const scan = await setup.scanner.scan("tool_result", ask.url);
  if (!scan.clean) return { refused: `Browser: the URL is refused: the egress scanner found ${scan.findings.map((f) => f.rule).join(", ")} in it` };
  const policy = policyOf(setup);
  const own = (url: string) => policy({ url, method: "GET", form_submit: false, page: null });
  const before = await own(ask.url);
  if (before !== null) return { refused: before };
  const shot = ask.screenshot === undefined ? null : insideRunDir(ask.run_dir, ask.screenshot);
  if (ask.screenshot !== undefined && shot === null) return { refused: "Browser: a screenshot is saved only inside the run folder" };
  const site_policy = { allow: setup.allow, dashboard_port: setup.dashboard_port };
  const page = await setup.backend.open({ url: ask.url, run_dir: ask.run_dir, policy: site_policy, allow: async (r) => (await policy(r)) === null });
  try {
    const after = page.url === ask.url ? null : await own(page.url); // where a redirect ended up passes the policy too
    if (after !== null) return { refused: after };
    const text = await page.text();
    if (shot !== null) await page.screenshot(shot);
    return { url: page.url, status: page.status, site: route.site, text, screenshot: shot === null ? null : relative(ask.run_dir, shot) };
  } finally {
    await page.close();
  }
}
