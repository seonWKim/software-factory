// The Chrome extension's sender (design 09-my-day): events are queued in chrome.storage.local and posted in batches
// with the paired token to POST /api/v1/activity/ingest; a down factory keeps them, up to 500 (oldest dropped first),
// and retries by backoff through alarms. Pairing posts an empty batch; the popup shows paired, paused or not
// connected; pause stops recording and sending at once and shows "paused" on the icon badge.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
type Tab = { url?: string; title?: string; incognito?: boolean };
type Answer = { status: number; json(): Promise<unknown> };
type Deps = { chrome: unknown; fetch: (url: string, init: { method: string; body: string }) => Promise<Answer>; now: () => Date };
type Event = Record<string, unknown>;
const sync = (await import(pathToFileURL(join(DIR, "sync.js")).href)) as {
  INGEST_PATH: string;
  QUEUE_LIMIT: number;
  FLUSH_ALARM: string;
  RUN_ALARM: string;
  RUN_POLL_MINUTES: number;
  PAUSED_BADGE: string;
  postScreenshot(d: Deps, id: string, screenshot: string): Promise<boolean>;
  pair(d: Deps, token: string, base?: string): Promise<string>;
  status(d: Deps): Promise<string>;
  record(d: Deps, tab: Tab, win?: object, extra?: { kind?: string; duration_ms?: number }): Promise<boolean>;
  flush(d: Deps): Promise<number>;
  onAlarm(d: Deps, alarm: { name: string }): Promise<void>;
  setPaused(d: Deps, paused: boolean): Promise<string>;
  restore(d: Deps): Promise<void>;
  backoffMinutes(attempts: number): number;
};

const LISTS = { skip_hosts: ["bank.com"], allow_hosts: [] };
const START = Date.parse("2026-12-04T09:00:00.000Z");
const tab = (url: string, title = "T"): Tab => ({ url, title, incognito: false });

/** A fake chrome and a fake intake; `down` makes every post fail as if the factory were not running. */
function fakes() {
  const store = new Map<string, unknown>();
  const alarms = new Map<string, Record<string, number>>();
  const badges: string[] = [];
  const posts: { url: string; method: string; body: { token: string; events: Event[] } }[] = [];
  const state = { down: false, status: 200, clock: START };
  const chrome = {
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
      set: async (v: Record<string, unknown>) => { for (const [k, x] of Object.entries(v)) store.set(k, structuredClone(x)); },
    } },
    alarms: { get: async (n: string) => alarms.get(n), create: async (n: string, o: Record<string, number>) => { alarms.set(n, o); } },
    action: { setBadgeText: async ({ text }: { text: string }) => { badges.push(text); } },
  };
  const fetch = async (url: string, init: { method: string; body: string }): Promise<Answer> => {
    if (state.down) throw new TypeError("Failed to fetch");
    const body = JSON.parse(init.body) as (typeof posts)[number]["body"];
    posts.push({ url, method: init.method, body });
    return { status: state.status, json: async () => (state.status === 200 ? { stored: body.events.length, skipped: 0, ...LISTS } : { error: "no" }) };
  };
  const deps: Deps = { chrome, fetch, now: () => new Date(state.clock++) };
  return { deps, store, alarms, badges, posts, state };
}

const queued = (f: ReturnType<typeof fakes>) => (f.store.get("queue") as Event[] | undefined) ?? [];
const sent = (f: ReturnType<typeof fakes>) => f.posts.flatMap((p) => p.body.events);

describe("pairing and status", () => {
  it("pairs with the pasted token by posting an empty batch to the intake, and shows paired", async () => {
    const f = fakes();
    expect(await sync.status(f.deps)).toBe("not_connected");
    expect(await sync.pair(f.deps, "  tok  ")).toBe("paired");
    expect(f.posts).toEqual([{ url: `http://localhost:4310${sync.INGEST_PATH}`, method: "POST", body: { token: "tok", events: [] } }]);
    expect(await sync.status(f.deps)).toBe("paired");
  });

  it("makes the run alarm when pairing, and again at browser start when it is missing", async () => {
    const f = fakes();
    await sync.pair(f.deps, "tok");
    expect(f.alarms.get(sync.RUN_ALARM)).toEqual({ periodInMinutes: sync.RUN_POLL_MINUTES });
    f.alarms.delete(sync.RUN_ALARM);
    await sync.restore(f.deps);
    expect(f.alarms.has(sync.RUN_ALARM)).toBe(true);
  });

  it("shows not connected for a token the factory refuses, or a factory that is down", async () => {
    const refused = fakes();
    refused.state.status = 401;
    expect(await sync.pair(refused.deps, "bad")).toBe("not_connected");
    const down = fakes();
    down.state.down = true;
    expect(await sync.pair(down.deps, "tok")).toBe("not_connected");
  });

  it("the popup has a token field, a pair button, the status and a pause button, and reads the three statuses", () => {
    const html = readFileSync(join(DIR, "popup.html"), "utf8");
    for (const id of ["token", "pair", "status", "pause"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("Settings &gt; My day");
    const js = readFileSync(join(DIR, "popup.js"), "utf8");
    expect(js).toMatch(/paired: "Paired", paused: "Paused", not_connected: "Not connected"/);
    expect(js).toContain("setPaused(");
  });
});

describe("events, batches and the queue", () => {
  let f: ReturnType<typeof fakes>;
  beforeEach(async () => {
    f = fakes();
    await sync.pair(f.deps, "tok");
    f.posts.length = 0;
  });

  it("an event carries url, title and visit start, and kind and duration_ms only when given", async () => {
    await sync.record(f.deps, tab("https://a.com/x", "A"));
    await sync.record(f.deps, tab("https://b.com/"), undefined, { kind: "focus" });
    await sync.record(f.deps, tab("https://c.com/"), undefined, { kind: "close", duration_ms: 0 });
    await sync.record(f.deps, tab("https://d.com/"), undefined, { kind: "visit", duration_ms: 1200 });
    await sync.record(f.deps, tab("https://e.com/"), undefined, { kind: "scroll", duration_ms: -5 });
    await sync.flush(f.deps);
    const events = sent(f);
    expect(events.map((e) => e.host)).toEqual(["a.com", "b.com", "c.com", "d.com", "e.com"]);
    expect(events[0]).toEqual({ host: "a.com", url: "https://a.com/x", title: "A", at: new Date(events[0]!.at as string).toISOString() });
    expect(events[1]).toMatchObject({ kind: "focus" });
    expect(events[1]).not.toHaveProperty("duration_ms");
    expect(events[2]).toMatchObject({ kind: "close", duration_ms: 0 });
    expect(events[3]).toMatchObject({ kind: "visit", duration_ms: 1200 });
    expect(events[4]).not.toHaveProperty("kind");
    expect(events[4]).not.toHaveProperty("duration_ms");
  });

  it("sends only fields the intake accepts", async () => {
    const posted = REGISTRY.capabilities.find((c) => c.id === "activity.ingest")!;
    const accepted = posted.input as unknown as { fields: { events: { json(): { items: { properties: object } } } } };
    const fields = Object.keys(accepted.fields.events.json().items.properties);
    await sync.record(f.deps, tab("https://a.com/"), undefined, { kind: "close", duration_ms: 3 });
    await sync.flush(f.deps);
    for (const key of Object.keys(sent(f)[0]!)) expect(fields).toContain(key);
  });

  it("queues events in chrome.storage.local without posting, then a flush posts them in batches with the token to the intake", async () => {
    for (let i = 0; i < 45; i++) await sync.record(f.deps, tab(`https://a.com/${i}`));
    expect(f.posts).toEqual([]);
    expect(queued(f)).toHaveLength(45);
    expect(f.alarms.has(sync.FLUSH_ALARM)).toBe(true);
    await sync.onAlarm(f.deps, { name: sync.FLUSH_ALARM });
    expect(f.posts.length).toBeGreaterThan(1);
    for (const p of f.posts) expect(p).toMatchObject({ url: `http://localhost:4310${sync.INGEST_PATH}`, method: "POST", body: { token: "tok" } });
    expect(sent(f).map((e) => e.url)).toEqual(Array.from({ length: 45 }, (_, i) => `https://a.com/${i}`));
    expect(queued(f)).toEqual([]);
  });

  it("posts events only to the intake, and the extension names no route but the intake, the steps route, the agent-active read and the run claim route", async () => {
    await sync.record(f.deps, tab("https://a.com/"));
    await sync.flush(f.deps);
    expect(f.posts.every((p) => p.url.endsWith("/api/v1/activity/ingest"))).toBe(true);
    for (const file of readdirSync(DIR).filter((x) => x.endsWith(".js"))) {
      const routes = readFileSync(join(DIR, file), "utf8").match(/\/api\/v1\/[a-z/.-]+/g) ?? [];
      expect(routes.every((r) => ["/api/v1/activity/ingest", "/api/v1/activity/steps", "/api/v1/computer/agent-active", "/api/v1/automation/pending"].includes(r)), file).toBe(true);
    }
  });

  it("posts a run's screenshot to its own screenshot route with the token, and answers whether it was stored", async () => {
    const f = fakes();
    await sync.pair(f.deps, "tok");
    f.posts.length = 0;
    expect(await sync.postScreenshot(f.deps, "run 1", "data:image/jpeg;base64,AAAA")).toBe(true);
    expect(f.posts).toEqual([{ url: "http://localhost:4310/api/v1/automation/pending/run%201/screenshot", method: "POST", body: { token: "tok", screenshot: "data:image/jpeg;base64,AAAA" } }]);
    f.state.status = 409;
    expect(await sync.postScreenshot(f.deps, "run 1", "data:image/jpeg;base64,AAAA")).toBe(false);
  });

  it("a down factory loses nothing: the queue keeps every event and the retry backs off through the flush alarm", async () => {
    f.state.down = true;
    for (let i = 0; i < 3; i++) await sync.record(f.deps, tab(`https://a.com/${i}`));
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      await sync.onAlarm(f.deps, { name: sync.FLUSH_ALARM });
      delays.push(f.alarms.get(sync.FLUSH_ALARM)!.delayInMinutes!);
      expect(queued(f)).toHaveLength(3);
    }
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThan(delays[i - 1]!);
    expect(sync.backoffMinutes(100)).toBe(sync.backoffMinutes(101));
    f.state.down = false;
    await sync.onAlarm(f.deps, { name: sync.FLUSH_ALARM });
    expect(sent(f).map((e) => e.url)).toEqual(["https://a.com/0", "https://a.com/1", "https://a.com/2"]);
    expect(queued(f)).toEqual([]);
    expect(f.store.get("attempts")).toBe(0);
  });

  it("keeps at most 500 events while the factory is down, dropping the oldest first", async () => {
    f.state.down = true;
    expect(sync.QUEUE_LIMIT).toBe(500);
    for (let i = 0; i < 505; i++) await sync.record(f.deps, tab(`https://a.com/${i}`));
    const q = queued(f);
    expect(q).toHaveLength(500);
    expect(q[0]!.url).toBe("https://a.com/5");
    expect(q.at(-1)!.url).toBe("https://a.com/504");
  });

  it("never waits on the factory to record: recording posts nothing even while it is down", async () => {
    f.state.down = true;
    expect(await sync.record(f.deps, tab("https://a.com/"))).toBe(true);
    expect(f.posts).toEqual([]);
  });

  it("a refused token marks the extension not connected and keeps the queue", async () => {
    await sync.record(f.deps, tab("https://a.com/"));
    f.state.status = 401;
    await sync.flush(f.deps);
    expect(await sync.status(f.deps)).toBe("not_connected");
    expect(queued(f)).toHaveLength(1);
  });
});

describe("pause", () => {
  it("records and sends nothing while paused, shows paused on the badge, and sends the queue after resume", async () => {
    const f = fakes();
    await sync.pair(f.deps, "tok");
    await sync.record(f.deps, tab("https://a.com/before"));
    expect(await sync.setPaused(f.deps, true)).toBe("paused");
    expect(f.badges.at(-1)).toBe("paused");
    expect(sync.PAUSED_BADGE).toBe("paused");
    f.posts.length = 0;
    expect(await sync.record(f.deps, tab("https://a.com/during"))).toBe(false);
    await sync.onAlarm(f.deps, { name: sync.FLUSH_ALARM });
    expect(f.posts).toEqual([]);
    expect(await sync.status(f.deps)).toBe("paused");

    await sync.restore(f.deps);
    expect(f.badges.at(-1)).toBe("paused");

    expect(await sync.setPaused(f.deps, false)).toBe("paired");
    expect(f.badges.at(-1)).toBe("");
    await sync.onAlarm(f.deps, { name: sync.FLUSH_ALARM });
    expect(sent(f).map((e) => e.url)).toEqual(["https://a.com/before"]);
  });
});
