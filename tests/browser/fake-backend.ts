// A BrowserBackend that starts no browser and reaches no network: each URL answers from `pages`; the requests a page
// "makes" (`requests`) go through the site policy's allow, and the ones it lets through are recorded as sent.

import { writeFileSync } from "node:fs";
import type { BrowserBackend, BrowserOpen, BrowserRequest } from "../../src/interfaces/browser.js";

export interface FakeBackend extends BrowserBackend {
  opened: BrowserOpen[];
  sent: BrowserRequest[];
  dropped: BrowserRequest[];
  closed: number;
}

export function fakeBackend(pages: Record<string, string> = {}, requests: Record<string, readonly BrowserRequest[]> = {}): FakeBackend {
  const b: FakeBackend = {
    opened: [], sent: [], dropped: [], closed: 0,
    async open(o) {
      b.opened.push(o);
      for (const r of requests[o.url] ?? []) (o.allow(r) ? b.sent : b.dropped).push(r);
      return {
        url: o.url,
        status: 200,
        text: async () => pages[o.url] ?? "",
        screenshot: async (path) => writeFileSync(path, "PNG"),
        close: async () => {
          b.closed++;
        },
      };
    },
  };
  return b;
}
