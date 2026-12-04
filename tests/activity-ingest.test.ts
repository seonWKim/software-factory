// The activity intake and the day capabilities (design 08-activity, phase 2 of 3 of local-task-tk_eae21a62-phase-2):
// POST /api/v1/activity/ingest is the declared capability activity.ingest, authorized by the pairing token in its body
// and taken without the Origin and CSRF checks; day.sources, day.pair and day.set-source list, pair and switch sources.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { callCapability, callWrite, registryWrites } from "../src/api/registry.js";
import type { UserId } from "../src/core/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { tokenHash } from "../src/identity/passport/token.js";
import { INGEST_PATH } from "../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner" as UserId;
const SOURCE = "browser";
const LISTS = { skip_hosts: ["mail.example.com"], allow_hosts: [] };

async function setup(source: string | null = SOURCE) {
  const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
  const d = { store, scanner: cleanScanner, clock, activity: { source, ...LISTS } } as unknown as ServerDeps;
  return { store, d };
}

/** A source's POST to the intake: on localhost, with no Origin and no CSRF token. */
const post = (d: ServerDeps, body: string, host = "127.0.0.1:4310") =>
  respond(d, { method: "POST", url: INGEST_PATH, host, contentType: "application/json", body });

const answer = (r: { body: string }) => JSON.parse(r.body) as Record<string, unknown>;

async function pair(d: ServerDeps): Promise<string> {
  const r = await callWrite(REGISTRY, d, "day.pair", {}, OWNER);
  expect(r.status).toBe(200);
  return (r.value as { token: string }).token;
}

const EVENTS = [
  { host: "a.com", at: "2026-12-04T09:00:00.000Z", url: "https://a.com/x", title: "A" },
  { host: "mail.example.com", at: "2026-12-04T09:10:00.000Z" },
  { host: "b.com", at: "2026-12-04T09:20:00.000Z" },
];

describe("activity.ingest", () => {
  it("is the declared capability at POST /api/v1/activity/ingest with permission source", () => {
    expect(ACTIVITY.find((c) => c.id === "activity.ingest")).toMatchObject({ method: "POST", permission: "source", path: INGEST_PATH, area: "activity" });
    expect(REGISTRY.capabilities.map((c) => c.id)).toContain("activity.ingest");
    expect(registryWrites(REGISTRY, INGEST_PATH)).toBe(true);
  });

  it("stores a valid token's events through the activity post, without the Origin and CSRF checks, and answers {stored, skipped}", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const r = await post(d, JSON.stringify({ token, events: EVENTS }));
    expect(r.status).toBe(200);
    expect(answer(r)).toEqual({ stored: 2, skipped: 1, ...LISTS });
    const stored = await store.listActivityEvents(10);
    expect(stored.map((e) => e.host)).toEqual(["b.com", "a.com"]);
    expect(stored.find((e) => e.host === "a.com")).toMatchObject({ source: SOURCE, url: "https://a.com/x", title: "A" });
    expect((await store.listActivitySources()).find((s) => s.source === SOURCE)?.last_event_at).toBe("2026-12-04T10:00:00.000Z");
  });

  it("answers stored 0 and skipped 0 with the skip and allow lists for a paired token posting no events", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const r = await post(d, JSON.stringify({ token, events: [] }));
    expect(r.status).toBe(200);
    expect(answer(r)).toEqual({ stored: 0, skipped: 0, skip_hosts: ["mail.example.com"], allow_hosts: [] });
    expect(await store.listActivityEvents(10)).toEqual([]);
  });

  it("answers 401 for an unknown token posting no events", async () => {
    const { d } = await setup();
    await pair(d);
    expect((await post(d, JSON.stringify({ token: "not-a-token", events: [] }))).status).toBe(401);
    expect((await post(d, JSON.stringify({ events: [] }))).status).toBe(401);
  });

  it("answers 401 for a missing or unknown token, 403 for a disabled source and 400 for a body that is not JSON; nothing is stored", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    expect((await post(d, JSON.stringify({ events: EVENTS }))).status).toBe(401);
    expect((await post(d, JSON.stringify({ token: "", events: EVENTS }))).status).toBe(401);
    expect((await post(d, JSON.stringify({ token: "not-a-token", events: EVENTS }))).status).toBe(401);
    expect((await post(d, "not json")).status).toBe(400);
    await store.setActivitySourceEnabled(SOURCE, false);
    expect((await post(d, JSON.stringify({ token, events: EVENTS }))).status).toBe(403);
    expect(await store.listActivityEvents(10)).toEqual([]);
  });

  it("is accepted only on the localhost host", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    expect((await post(d, JSON.stringify({ token, events: EVENTS }), "evil.example.com")).status).toBe(403);
    expect(await store.listActivityEvents(10)).toEqual([]);
  });

  it("accepts the optional kind (visit, focus, close) and duration_ms, stores them, and day.recent answers them", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const events = [
      { host: "a.com", at: "2026-12-04T09:00:00.000Z", url: "https://a.com/", kind: "visit" },
      { host: "b.com", at: "2026-12-04T09:01:00.000Z", kind: "focus", duration_ms: 0 },
      { host: "c.com", at: "2026-12-04T09:02:00.000Z", kind: "close", duration_ms: 65_000 },
      { host: "d.com", at: "2026-12-04T09:03:00.000Z", duration_ms: 1500 },
    ];
    const r = await post(d, JSON.stringify({ token, events }));
    expect(r.status).toBe(200);
    expect(answer(r)).toMatchObject({ stored: 4, skipped: 0 });
    const stored = await store.listActivityEvents(10);
    expect(stored.find((e) => e.host === "a.com")).toMatchObject({ kind: "visit" });
    expect(stored.find((e) => e.host === "a.com")).not.toHaveProperty("duration_ms");
    expect(stored.find((e) => e.host === "b.com")).toMatchObject({ kind: "focus", duration_ms: 0 });
    expect(stored.find((e) => e.host === "c.com")).toMatchObject({ kind: "close", duration_ms: 65_000 });
    expect(stored.find((e) => e.host === "d.com")).toMatchObject({ duration_ms: 1500 });
    expect(stored.find((e) => e.host === "d.com")).not.toHaveProperty("kind");
    const recent = await callCapability(REGISTRY, d, "day.recent", {}, new Withholder(cleanScanner));
    expect(recent.status).toBe(200);
    expect((recent.value as { events: Record<string, unknown>[] }).events.find((e) => e.host === "c.com")).toMatchObject({ kind: "close", duration_ms: 65_000 });
  });

  it("answers 400 for any other field, a kind not in the list, or a duration_ms that is negative or not an integer; nothing is stored", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const at = "2026-12-04T09:00:00.000Z";
    const bad = [
      { host: "a.com", at, duration: 5 },
      { host: "a.com", at, tab_id: 3 },
      { host: "a.com", at, kind: "scroll" },
      { host: "a.com", at, kind: "" },
      { host: "a.com", at, duration_ms: -1 },
      { host: "a.com", at, duration_ms: 1.5 },
      { host: "a.com", at, duration_ms: "100" },
    ];
    for (const e of bad) {
      const r = await post(d, JSON.stringify({ token, events: [{ host: "ok.com", at }, e] }));
      expect(r.status, JSON.stringify(e)).toBe(400);
    }
    expect((await post(d, JSON.stringify({ token, events: [], extra: true }))).status).toBe(400);
    expect(await store.listActivityEvents(10)).toEqual([]);
  });

  it("answers 404, and day.pair and day.set-source answer 404, with plugins.activity_source left out", async () => {
    const { store, d } = await setup(null);
    await store.pairActivitySource(SOURCE, tokenHash("t"));
    expect((await post(d, JSON.stringify({ token: "t", events: EVENTS }))).status).toBe(404);
    expect((await post(d, JSON.stringify({ token: "t", events: [] }))).status).toBe(404);
    expect((await callWrite(REGISTRY, d, "day.pair", {}, OWNER)).status).toBe(404);
    expect((await callWrite(REGISTRY, d, "day.set-source", { source: SOURCE, enabled: false }, OWNER)).status).toBe(404);
    expect(await store.listActivityEvents(10)).toEqual([]);
  });
});

describe("day.pair, day.sources and day.set-source", () => {
  it("declares the owner permission on day.pair and day.set-source, and read on day.sources", () => {
    expect(ACTIVITY.find((c) => c.id === "day.pair")).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/activity/sources/pair" });
    expect(ACTIVITY.find((c) => c.id === "day.set-source")).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/activity/sources/enabled" });
    expect(ACTIVITY.find((c) => c.id === "day.sources")).toMatchObject({ method: "GET", permission: "read", path: "/api/v1/activity/sources" });
  });

  it("day.pair answers a new token once and stores only its hash; pairing again replaces the old token", async () => {
    const { store, d } = await setup();
    const first = await pair(d);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await store.findActivitySourceByTokenHash(tokenHash(first))).toMatchObject({ source: SOURCE, enabled: true });
    const second = await pair(d);
    expect(second).not.toBe(first);
    expect(await store.findActivitySourceByTokenHash(tokenHash(first))).toBeNull();
    expect(await store.findActivitySourceByTokenHash(tokenHash(second))).toMatchObject({ source: SOURCE });
    expect((await post(d, JSON.stringify({ token: first, events: EVENTS }))).status).toBe(401);
    expect(JSON.stringify(await store.listActivitySources())).not.toContain(second);
  });

  it("day.sources answers the sources and the skip and allow lists", async () => {
    const { d } = await setup();
    await pair(d);
    const r = await callCapability(REGISTRY, d, "day.sources", {}, new Withholder(cleanScanner));
    expect(r.status).toBe(200);
    expect(r.value).toEqual({
      sources: [{ source: SOURCE, enabled: true, paired_at: "2026-12-04T10:00:00.000Z", last_event_at: null }],
      skip_hosts: LISTS.skip_hosts,
      allow_hosts: LISTS.allow_hosts,
    });
    const { d: none } = await setup(null);
    expect((await callCapability(REGISTRY, none, "day.sources", {}, new Withholder(cleanScanner))).value).toMatchObject({ sources: [] });
  });

  it("day.set-source turns a paired source off and on, and answers 404 for a name that is not paired", async () => {
    const { store, d } = await setup();
    await pair(d);
    expect(await callWrite(REGISTRY, d, "day.set-source", { source: SOURCE, enabled: false }, OWNER)).toMatchObject({ status: 200, value: { source: SOURCE, enabled: false } });
    expect((await store.listActivitySources()).find((s) => s.source === SOURCE)?.enabled).toBe(false);
    expect(await callWrite(REGISTRY, d, "day.set-source", { source: SOURCE, enabled: true }, OWNER)).toMatchObject({ status: 200, value: { enabled: true } });
    expect((await store.listActivitySources()).find((s) => s.source === SOURCE)?.enabled).toBe(true);
    expect((await callWrite(REGISTRY, d, "day.set-source", { source: "nobody", enabled: true }, OWNER)).status).toBe(404);
  });
});
