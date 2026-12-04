// The Chrome extension's event filter (design 09-my-day): incognito tabs and windows, pages that are not http or https,
// and hosts the skip and allow lists refuse are dropped before anything is queued. The lists come from the intake's
// answer at pairing and every 30 minutes after, by an alarm; the factory filters again with the same rule.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { hostAllowed as factoryHostAllowed } from "../src/activity/record.js";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
type Lists = { skip_hosts: string[]; allow_hosts: string[] };
type Tab = { url?: string; title?: string; incognito?: boolean; windowId?: number };
type Deps = { chrome: unknown; fetch: (url: string, init: { body: string }) => Promise<{ status: number; json(): Promise<unknown> }>; now: () => Date };
const filter = (await import(pathToFileURL(join(DIR, "filter.js")).href)) as {
  hostAllowed(host: string, lists: Lists): boolean;
  eventFor(tab: Tab, win: { incognito?: boolean } | undefined, o: { lists: Lists; paused: boolean; at: string }): Record<string, unknown> | null;
};
const sync = (await import(pathToFileURL(join(DIR, "sync.js")).href)) as {
  REFRESH_ALARM: string;
  REFRESH_MINUTES: number;
  pair(d: Deps, token: string): Promise<string>;
  record(d: Deps, tab: Tab, win?: { incognito?: boolean }): Promise<boolean>;
  flush(d: Deps): Promise<number>;
  onAlarm(d: Deps, alarm: { name: string }): Promise<void>;
};

const LISTS: Lists = { skip_hosts: ["mail.google.com", "bank.com"], allow_hosts: [] };
const AT = "2026-12-04T09:00:00.000Z";
const tab = (url: string, more: Partial<Tab> = {}): Tab => ({ url, title: "T", incognito: false, windowId: 1, ...more });

/** A fake chrome (storage.local, alarms, action) and a fake intake that answers with `lists` and records each body. */
function fakes(lists: Lists = LISTS) {
  const store = new Map<string, unknown>();
  const alarms = new Map<string, Record<string, number>>();
  const posts: { url: string; body: { token: string; events: Record<string, unknown>[] } }[] = [];
  const answer = { lists };
  const chrome = {
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
      set: async (v: Record<string, unknown>) => { for (const [k, x] of Object.entries(v)) store.set(k, structuredClone(x)); },
    } },
    alarms: { get: async (n: string) => alarms.get(n), create: async (n: string, o: Record<string, number>) => { alarms.set(n, o); } },
    action: { setBadgeText: async () => undefined },
  };
  const fetch = async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as (typeof posts)[number]["body"];
    posts.push({ url, body });
    return { status: 200, json: async () => ({ stored: body.events.length, skipped: 0, ...answer.lists }) };
  };
  const deps: Deps = { chrome, fetch, now: () => new Date(AT) };
  return { deps, store, alarms, posts, answer };
}

describe("the event filter", () => {
  const opts = { lists: LISTS, paused: false, at: AT };

  it("drops incognito tabs and tabs in incognito windows", () => {
    expect(filter.eventFor(tab("https://a.com/", { incognito: true }), undefined, opts)).toBeNull();
    expect(filter.eventFor(tab("https://a.com/"), { incognito: true }, opts)).toBeNull();
    expect(filter.eventFor(tab("https://a.com/"), { incognito: false }, opts)).toMatchObject({ host: "a.com" });
  });

  it("records only http and https pages", () => {
    for (const url of ["chrome://settings/", "chrome-extension://abc/popup.html", "file:///Users/me/a.txt", "about:blank", "data:text/html,hi", "ftp://a.com/x", "view-source:https://a.com/", "", "not a url"]) {
      expect(filter.eventFor(tab(url), undefined, opts), url).toBeNull();
    }
    expect(filter.eventFor(tab("http://a.com/x"), undefined, opts)).toMatchObject({ host: "a.com", url: "http://a.com/x" });
    expect(filter.eventFor(tab("https://B.com/y"), undefined, opts)).toMatchObject({ host: "b.com" });
    expect(filter.eventFor({ title: "no url" }, undefined, opts)).toBeNull();
  });

  it("drops skipped hosts and their subdomains, and hosts outside a non-empty allow list, the skip list winning", () => {
    expect(filter.eventFor(tab("https://mail.google.com/inbox"), undefined, opts)).toBeNull();
    expect(filter.eventFor(tab("https://www.bank.com/"), undefined, opts)).toBeNull();
    expect(filter.eventFor(tab("https://notbank.com/"), undefined, opts)).not.toBeNull();
    const allow = { lists: { skip_hosts: ["x.work.com"], allow_hosts: ["work.com"] }, paused: false, at: AT };
    expect(filter.eventFor(tab("https://docs.work.com/"), undefined, allow)).not.toBeNull();
    expect(filter.eventFor(tab("https://x.work.com/"), undefined, allow)).toBeNull();
    expect(filter.eventFor(tab("https://news.com/"), undefined, allow)).toBeNull();
  });

  it("reads the lists as the factory does, so the factory's own filter agrees with the browser's", () => {
    const cases: [string, Lists][] = [
      ["mail.google.com", LISTS], ["a.mail.google.com", LISTS], ["google.com", LISTS], ["BANK.com", LISTS],
      ["docs.work.com", { skip_hosts: [], allow_hosts: ["work.com"] }], ["work.org", { skip_hosts: [], allow_hosts: ["work.com"] }],
      ["x.work.com", { skip_hosts: ["x.work.com"], allow_hosts: ["work.com"] }],
    ];
    for (const [host, lists] of cases) expect(filter.hostAllowed(host, lists), host).toBe(factoryHostAllowed(host, lists));
  });
});

describe("filtering before anything is queued or sent", () => {
  let f: ReturnType<typeof fakes>;
  beforeEach(async () => {
    f = fakes();
    expect(await sync.pair(f.deps, "tok")).toBe("paired");
  });

  it("fetches the lists at pairing by posting an empty batch, and sets a 30-minute refresh alarm", () => {
    expect(f.posts).toEqual([{ url: expect.stringMatching(/\/api\/v1\/activity\/ingest$/), body: { token: "tok", events: [] } }]);
    expect(f.store.get("lists")).toEqual(LISTS);
    expect(sync.REFRESH_MINUTES).toBe(30);
    expect(f.alarms.get(sync.REFRESH_ALARM)).toEqual({ periodInMinutes: 30 });
  });

  it("queues nothing for an incognito tab or window, a skipped host or a page that is not http or https", async () => {
    expect(await sync.record(f.deps, tab("https://a.com/", { incognito: true }))).toBe(false);
    expect(await sync.record(f.deps, tab("https://a.com/"), { incognito: true })).toBe(false);
    expect(await sync.record(f.deps, tab("https://mail.google.com/"))).toBe(false);
    expect(await sync.record(f.deps, tab("chrome://newtab/"))).toBe(false);
    expect(f.store.get("queue") ?? []).toEqual([]);
    await sync.flush(f.deps);
    expect(f.posts.flatMap((p) => p.body.events)).toEqual([]);
  });

  it("the refresh alarm fetches new lists, and a queued event on a newly skipped host is dropped without being sent", async () => {
    expect(await sync.record(f.deps, tab("https://news.com/a"))).toBe(true);
    expect(await sync.record(f.deps, tab("https://docs.com/b"))).toBe(true);
    f.answer.lists = { skip_hosts: [...LISTS.skip_hosts, "news.com"], allow_hosts: [] };
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.store.get("lists")).toEqual(f.answer.lists);
    const sent = f.posts.flatMap((p) => p.body.events).map((e) => e.host);
    expect(sent).toEqual(["docs.com"]);
    expect(f.store.get("queue")).toEqual([]);
    expect(await sync.record(f.deps, tab("https://news.com/c"))).toBe(false);
  });

  it("before pairing nothing is queued, since the extension has no lists yet", async () => {
    const fresh = fakes();
    expect(await sync.record(fresh.deps, tab("https://a.com/"))).toBe(false);
    expect(fresh.store.get("queue")).toBeUndefined();
  });
});
