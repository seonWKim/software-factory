// A BrowserBackend that starts no browser and reaches no network: each URL answers from `pages`; the requests a page
// "makes" (`requests`) go through the site policy's allow, sent by that page, and the ones it lets through are
// recorded as sent. A `redirects` entry sends the page on to another URL, asked of allow as sent by the first; a
// refused redirect fails the open, as Chrome's blocked navigation does. Names resolve from `dns` (none: no address).

import { writeFileSync } from "node:fs";
import type { BrowserBackend, BrowserOpen, BrowserRequest } from "../../src/interfaces/browser.js";
import type { BrowserSetup } from "../../src/browser/read-page.js";
import { cleanScanner } from "../helpers/fakes/config.js";

export interface FakeBackend extends BrowserBackend {
  opened: BrowserOpen[];
  sent: BrowserRequest[];
  dropped: BrowserRequest[];
  resolved: string[];
  closed: number;
}

type Ask = Omit<BrowserRequest, "page"> & { page?: string | null };

export function fakeBackend(
  pages: Record<string, string> = {},
  requests: Record<string, readonly Ask[]> = {},
  o: { redirects?: Record<string, string>; dns?: Record<string, string[]> } = {},
): FakeBackend {
  const b: FakeBackend = {
    opened: [], sent: [], dropped: [], resolved: [], closed: 0,
    async resolve(host) {
      b.resolved.push(host);
      return o.dns?.[host] ?? [];
    },
    async open(open) {
      b.opened.push(open);
      let url = open.url;
      const to = o.redirects?.[url];
      if (to !== undefined) {
        const hop = { url: to, method: "GET", form_submit: false, page: url };
        if (!(await open.allow(hop))) throw new Error(`Browser: ${url} did not load (net::ERR_BLOCKED_BY_CLIENT)`);
        url = to;
      }
      for (const r of requests[open.url] ?? []) {
        const req = { ...r, page: r.page === undefined ? url : r.page };
        ((await open.allow(req)) ? b.sent : b.dropped).push(req);
      }
      return {
        url,
        status: 200,
        text: async () => pages[url] ?? "",
        screenshot: async (path) => writeFileSync(path, "PNG"),
        close: async () => {
          b.closed++;
        },
      };
    },
  };
  return b;
}

/** The setup a test reads pages through: `backend`, a clean egress scanner, `allow`, and no dashboard port unless given. */
export function setupOf(backend: BrowserBackend, allow: readonly string[] = [], more: Partial<BrowserSetup> = {}): BrowserSetup {
  return { backend, scanner: cleanScanner, allow, dashboard_port: null, ...more };
}
