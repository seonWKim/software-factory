// The activity intake and the day capabilities (design 08-activity, phase 2 of 3 of local-task-tk_eae21a62-phase-2):
// POST /api/v1/activity/ingest is the declared capability activity.ingest, authorized by the pairing token in its body
// and taken without the Origin and CSRF checks; day.sources, day.pair and day.set-source list, pair and switch sources.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { callCapability, callWrite, registryWrites } from "../src/api/registry.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { tokenHash } from "../src/identity/passport/token.js";
import { INGEST_PATH, STEPS_PATH } from "../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { newCsrfToken } from "../src/ui/settings-api.js";

const OWNER = "local:owner" as UserId;
const SOURCE = "browser";
const LISTS = { skip_hosts: ["mail.example.com"], allow_hosts: [] };

async function setup(source: string | null = SOURCE) {
  const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
  const d = { store, scanner: cleanScanner, clock, activity: { source, ...LISTS } } as unknown as ServerDeps;
  return { store, d };
}

/** A source's POST to the intake: on localhost, with no Origin and no CSRF token. */
const post = (d: ServerDeps, body: string, host = "127.0.0.1:4310", url = INGEST_PATH) =>
  respond(d, { method: "POST", url, host, contentType: "application/json", body });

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
    expect(answer(r)).toEqual({ stored: 2, skipped: 1, ...LISTS, steps_hosts: [], steps_scope: "listed" });
    const stored = await store.listActivityEvents(10);
    expect(stored.map((e) => e.host)).toEqual(["b.com", "a.com"]);
    expect(stored.find((e) => e.host === "a.com")).toMatchObject({ source: SOURCE, url: "https://a.com/x", title: "A" });
    expect((await store.listActivitySources()).find((s) => s.source === SOURCE)?.last_event_at).toBe("2026-12-04T10:00:00.000Z");
  });

  it("answers stored 0 and skipped 0 with the skip, allow and steps host lists for a paired token posting no events", async () => {
    const { store, d } = await setup();
    await store.setSettingOverride({ key: "activity.steps_hosts", project: "", value: JSON.stringify(["docs.example.com"]), actor: OWNER });
    const token = await pair(d);
    const r = await post(d, JSON.stringify({ token, events: [] }));
    expect(r.status).toBe(200);
    expect(answer(r)).toEqual({ stored: 0, skipped: 0, skip_hosts: ["mail.example.com"], allow_hosts: [], steps_hosts: ["docs.example.com"], steps_scope: "listed" });
    expect(await store.listActivityEvents(10)).toEqual([]);
  });

  it("carries steps_scope all once the owner sets it, also for a post with no events", async () => {
    const { store, d } = await setup();
    await store.setSettingOverride({ key: "activity.steps_scope", project: "", value: JSON.stringify("all"), actor: OWNER });
    const token = await pair(d);
    expect(answer(await post(d, JSON.stringify({ token, events: [] })))).toMatchObject({ stored: 0, skipped: 0, steps_scope: "all" });
    expect(answer(await post(d, JSON.stringify({ token, events: EVENTS })))).toMatchObject({ stored: 2, skipped: 1, steps_scope: "all" });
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
      selected: SOURCE,
      available: expect.arrayContaining(["chrome"]),
      skip_hosts: LISTS.skip_hosts,
      allow_hosts: LISTS.allow_hosts,
    });
    const { d: none } = await setup(null);
    expect((await callCapability(REGISTRY, none, "day.sources", {}, new Withholder(cleanScanner))).value).toMatchObject({ sources: [], selected: null });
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

// activity.steps (design 08-activity, phase 1 of 3 of local-task-tk_b2536a3e): a paired source's page steps, only
// the step fields, stored only on a host the owner opted in (activity.steps_hosts) and not on the skip list.
describe("activity.steps", () => {
  const STEP = { url: "https://docs.example.com/form", at: "2026-12-04T09:00:00.000Z", action: "click", role: "button", name: "Save", order: 0 };
  const steps = (d: ServerDeps, body: unknown) => callWrite(REGISTRY, d, "activity.steps", body, OWNER);
  async function optedIn(hosts: string[]) {
    const s = await setup();
    await s.store.setSettingOverride({ key: "activity.steps_hosts", project: "", value: JSON.stringify(hosts), actor: OWNER });
    return { ...s, token: await pair(s.d) };
  }

  it("is the declared capability at POST /api/v1/activity/steps with permission source", () => {
    expect(ACTIVITY.find((c) => c.id === "activity.steps")).toMatchObject({ method: "POST", permission: "source", path: "/api/v1/activity/steps", area: "activity" });
    expect(REGISTRY.capabilities.map((c) => c.id)).toContain("activity.steps");
  });

  it("stores the step fields of each step on an opted-in host or a subdomain of one, and drops the rest", async () => {
    const { store, d, token } = await optedIn(["example.com"]);
    const r = await steps(d, { token, steps: [
      STEP,
      { ...STEP, url: "https://other.test/a", order: 1 },
      { ...STEP, action: "input", role: "textbox", name: "Email", order: 2 },
      { ...STEP, url: "not a url", order: 3 },
    ] });
    expect(r).toMatchObject({ status: 200, value: { stored: 2, skipped: 2 } });
    const stored = await store.listFlowSteps(10);
    expect(stored.map((s) => s.name)).toEqual(["Email", "Save"]);
    expect(stored[1]).toMatchObject({ source: SOURCE, url: STEP.url, at: STEP.at, action: "click", role: "button", name: "Save", order: 0 });
  });

  it("drops every step while no host is opted in (the default)", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    expect(await steps(d, { token, steps: [STEP] })).toMatchObject({ status: 200, value: { stored: 0, skipped: 1 } });
    expect(await store.listFlowSteps(10)).toEqual([]);
  });

  it("drops a step on a skip-list host even when its host is opted in", async () => {
    const { store, d, token } = await optedIn(["mail.example.com", "docs.example.com"]);
    const r = await steps(d, { token, steps: [{ ...STEP, url: "https://mail.example.com/inbox" }, { ...STEP, order: 1 }] });
    expect(r).toMatchObject({ status: 200, value: { stored: 1, skipped: 1 } });
    expect((await store.listFlowSteps(10)).map((s) => s.url)).toEqual([STEP.url]);
  });

  it("cuts a control name longer than 80 characters to 80 before it is stored", async () => {
    const { store, d, token } = await optedIn(["docs.example.com"]);
    expect((await steps(d, { token, steps: [{ ...STEP, name: "n".repeat(120) }] })).status).toBe(200);
    expect((await store.listFlowSteps(1))[0]!.name).toBe("n".repeat(80));
  });

  it("answers 400 for another action, any other field (such as typed text) or a negative order, storing nothing", async () => {
    const { store, d, token } = await optedIn(["docs.example.com"]);
    for (const bad of [{ ...STEP, action: "scroll" }, { ...STEP, value: "typed secret" }, { ...STEP, text: "typed" }, { ...STEP, order: -1 }]) {
      expect((await steps(d, { token, steps: [bad] })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await steps(d, { token, steps: [STEP], extra: true })).status).toBe(400);
    expect(await store.listFlowSteps(10)).toEqual([]);
  });

  it("is posted by a source like the intake: no Origin or CSRF token, a token required, on the localhost host only", async () => {
    const { store, d, token } = await optedIn(["docs.example.com"]);
    expect(STEPS_PATH).toBe("/api/v1/activity/steps");
    expect((await post(d, JSON.stringify({ steps: [STEP] }), undefined, STEPS_PATH)).status).toBe(401);
    expect((await post(d, JSON.stringify({ token: "", steps: [STEP] }), undefined, STEPS_PATH)).status).toBe(401);
    expect((await post(d, JSON.stringify({ token, steps: [STEP] }), "evil.example.com", STEPS_PATH)).status).toBe(403);
    expect((await post(d, JSON.stringify({ token, steps: [STEP] }), undefined, `${STEPS_PATH}/x`)).status).not.toBe(200);
    expect(await store.listFlowSteps(10)).toEqual([]);
    const r = await post(d, JSON.stringify({ token, steps: [STEP] }), undefined, STEPS_PATH);
    expect(r.status).toBe(200);
    expect(answer(r)).toEqual({ stored: 1, skipped: 0 });
  });

  it("answers 401 for a missing or unknown token, 403 for a source turned off, 404 with no source configured", async () => {
    const { d, token } = await optedIn(["docs.example.com"]);
    expect((await steps(d, { steps: [STEP] })).status).toBe(401);
    expect((await steps(d, { token: "not-a-token", steps: [STEP] })).status).toBe(401);
    await callWrite(REGISTRY, d, "day.set-source", { source: SOURCE, enabled: false }, OWNER);
    expect((await steps(d, { token, steps: [STEP] })).status).toBe(403);
    const { d: none } = await setup(null);
    expect((await steps(none, { token, steps: [STEP] })).status).toBe(404);
  });
});

// activity.steps_scope (design 08-activity, phase 1 of 3 of local-task-tk_3d9a04e5): with scope all, a step is stored
// on any host the skip list and a non-empty allow list let through, without the host on activity.steps_hosts.
describe("activity.steps with activity.steps_scope", () => {
  const STEP = { url: "https://docs.example.com/form", at: "2026-12-04T09:00:00.000Z", action: "click", role: "button", name: "Save", order: 0 };
  const steps = (d: ServerDeps, body: unknown) => callWrite(REGISTRY, d, "activity.steps", body, OWNER);
  async function scoped(scope: "all" | "listed", hosts: string[] = [], allow: string[] = []) {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
    const d = { store, scanner: cleanScanner, clock, activity: { source: SOURCE, skip_hosts: ["mail.example.com"], allow_hosts: allow } } as unknown as ServerDeps;
    await store.setSettingOverride({ key: "activity.steps_scope", project: "", value: JSON.stringify(scope), actor: OWNER });
    if (hosts.length > 0) await store.setSettingOverride({ key: "activity.steps_hosts", project: "", value: JSON.stringify(hosts), actor: OWNER });
    return { store, d, token: await pair(d) };
  }

  it("with all, stores a step on a host that is not opted in, and drops one on a skip-listed host or a domain it is under", async () => {
    const { store, d, token } = await scoped("all");
    const r = await steps(d, { token, steps: [STEP, { ...STEP, url: "https://other.test/a", order: 1 }, { ...STEP, url: "https://mail.example.com/inbox", order: 2 }, { ...STEP, url: "https://x.mail.example.com/", order: 3 }] });
    expect(r).toMatchObject({ status: 200, value: { stored: 2, skipped: 2 } });
    expect((await store.listFlowSteps(10)).map((s) => s.url).sort()).toEqual(["https://docs.example.com/form", "https://other.test/a"]);
  });

  it("with all, drops a step on a skip-listed host even when the host is opted in", async () => {
    const { store, d, token } = await scoped("all", ["mail.example.com"]);
    expect(await steps(d, { token, steps: [{ ...STEP, url: "https://mail.example.com/inbox" }] })).toMatchObject({ status: 200, value: { stored: 0, skipped: 1 } });
    expect(await store.listFlowSteps(10)).toEqual([]);
  });

  it("with all, drops a step outside a non-empty allow list", async () => {
    const { store, d, token } = await scoped("all", [], ["example.com"]);
    expect(await steps(d, { token, steps: [STEP, { ...STEP, url: "https://other.test/a", order: 1 }] })).toMatchObject({ status: 200, value: { stored: 1, skipped: 1 } });
    expect((await store.listFlowSteps(10)).map((s) => s.url)).toEqual([STEP.url]);
  });

  it("with listed, stores only on an opted-in host, and none with an empty opt-in list", async () => {
    const listed = await scoped("listed", ["docs.example.com"]);
    expect(await steps(listed.d, { token: listed.token, steps: [STEP, { ...STEP, url: "https://other.test/a", order: 1 }] })).toMatchObject({ status: 200, value: { stored: 1, skipped: 1 } });
    const empty = await scoped("listed");
    expect(await steps(empty.d, { token: empty.token, steps: [STEP] })).toMatchObject({ status: 200, value: { stored: 0, skipped: 1 } });
    expect(await empty.store.listFlowSteps(10)).toEqual([]);
  });

  for (const scope of ["all", "listed"] as const) {
    it(`with ${scope}, drops a step with no page host or an unparseable time, and answers 400 for typed text`, async () => {
      const { store, d, token } = await scoped(scope, ["docs.example.com"]);
      expect(await steps(d, { token, steps: [{ ...STEP, url: "not a url" }, { ...STEP, at: "not a time", order: 1 }] })).toMatchObject({ status: 200, value: { stored: 0, skipped: 2 } });
      expect((await steps(d, { token, steps: [{ ...STEP, value: "typed secret" }] })).status).toBe(400);
      expect(await store.listFlowSteps(10)).toEqual([]);
    });
  }
});

// day.select-source (design 08-activity, phase 1 of 2 of local-task-tk_805e9ef1): the owner turns one source on through
// the integrations setting's activity_source entry, written by the settings write, and every reader takes it per request.
describe("day.select-source", () => {
  /** setup's deps with the owner check and the Settings write wired, as the dashboard's server has them. */
  async function owned(source: string | null = null) {
    const { store, d } = await setup(source);
    await store.claimOwner(OWNER);
    const csrfToken = newCsrfToken();
    const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken, log: silent };
    const settings = { base: { file: {}, layers: { defaults: {}, projects: {} } }, repo: { owner: "o", name: "r" }, actor: OWNER, resolveProject: async () => null, csrfToken };
    return { store, d: { ...d, pauses, settings } as unknown as ServerDeps };
  }
  /** The page's POST: on localhost, with its Origin and CSRF token. */
  const select = async (d: ServerDeps, source: string | null) => {
    const r = await respond(d, {
      method: "POST", url: "/api/v1/activity/sources/select", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json",
      csrfToken: (d.pauses as UiPauses).csrfToken, body: JSON.stringify({ source }),
    });
    return { status: r.status, value: answer(r) };
  };
  const sources = async (d: ServerDeps) => (await callCapability(REGISTRY, d, "day.sources", {}, new Withholder(cleanScanner))).value as Record<string, unknown>;

  it("is declared once, an owner POST at /api/v1/activity/sources/select, after day.set-source", () => {
    expect(ACTIVITY.filter((c) => c.id === "day.select-source").map((c) => [c.method, c.path, c.permission])).toEqual([["POST", "/api/v1/activity/sources/select", "owner"]]);
    const ids = ACTIVITY.map((c) => c.id);
    expect(ids.indexOf("day.select-source")).toBe(ids.indexOf("day.set-source") + 1);
    expect(registryWrites(REGISTRY, "/api/v1/activity/sources/select")).toBe(true);
  });

  it("writes the integrations entry with its audit record, and day.sources and the intake take it on the next request", async () => {
    const { store, d } = await owned(null);
    expect(await sources(d)).toMatchObject({ selected: null });
    expect((await callWrite(REGISTRY, d, "day.pair", {}, OWNER)).status).toBe(404);
    expect(await select(d, "chrome")).toMatchObject({ status: 200, value: { source: "chrome", selected: "chrome" } });
    const row = (await store.listSettingOverrides()).find((o) => o.key === "integrations");
    expect(JSON.parse(row!.value)).toEqual({ activity_source: "chrome" });
    expect((await store.listSettingChanges(10)).find((c) => c.key === "integrations")).toMatchObject({ actor: OWNER, new_value: row!.value });
    expect(await sources(d)).toMatchObject({ selected: "chrome", available: expect.arrayContaining(["chrome"]) });
    expect(await callWrite(REGISTRY, d, "day.pair", {}, OWNER)).toMatchObject({ status: 200, value: { source: "chrome" } });
  });

  it("null removes the entry, so the configured source is on again, and keeps the other entries", async () => {
    const { store, d } = await owned(SOURCE);
    await store.setSettingOverride({ key: "integrations", project: "", value: JSON.stringify({ tacit: "none" }), actor: OWNER });
    await select(d, "chrome");
    expect(await sources(d)).toMatchObject({ selected: "chrome" });
    expect(await select(d, null)).toMatchObject({ status: 200, value: { source: null, selected: SOURCE } });
    const row = (await store.listSettingOverrides()).find((o) => o.key === "integrations");
    expect(JSON.parse(row!.value)).toEqual({ tacit: "none" });
  });

  it("refuses a name that is not an available activity source, and writes nothing", async () => {
    const { store, d } = await owned(null);
    const r = await select(d, "nobody");
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.value)).toMatch(/available: .*chrome/);
    expect((await store.listSettingOverrides()).find((o) => o.key === "integrations")).toBeUndefined();
  });
});
