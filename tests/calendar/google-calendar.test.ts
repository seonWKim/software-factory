import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_SYNC_MS, syncCalendars } from "../../src/calendar/index.js";
import { syncWindow as windowAt } from "../../src/calendar/calendar-sync.js";
import descriptor, { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } from "../../src/calendar/plugins/google-calendar/google-calendar.plugin.js";
import {
  CALENDAR_EVENTS_SCOPE,
  CALENDAR_READONLY_SCOPE,
  EVENTS_API,
  GoogleCalendarSource,
  INVALID_GRANT,
  type HttpClient,
  type HttpRequest,
  TOKEN_URL,
  calendarIds,
} from "../../src/calendar/plugins/google-calendar/google-calendar-source.js";
import { build } from "../../src/compose.js";
import { loadConfig } from "../../src/load-config.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { Secret, SecretName, SecretStore } from "../../src/shared/secret-store.js";
import { REGISTRY } from "../../src/plugins.js";
import type { SqlDriver } from "../../src/state/index.js";
import { toolchainEnvKeyRefusal } from "../../src/shared/tools/policy.js";
import { buildAgentEnv } from "../../src/impl/runner/claude-code-runner.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { FakeAuth } from "../helpers/fakes/runner.js";
import { FakeSource } from "../helpers/fakes/source.js";
import { cleanScanner, config, fakeRepoLookup } from "../helpers/fakes/config.js";
import { newStore } from "../helpers/store.js";
import { tempDir } from "../helpers/temp-dir.js";

// The google-calendar CalendarSource (docs/plugins/calendar-source.md). No test calls Google: every request goes to
// the fake HTTP client below, secrets come from a fake SecretStore that records each get, and time from FakeClock.

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const SOURCE_FILE = join(REPO_ROOT, "src", "calendar", "plugins", "google-calendar", "google-calendar-source.ts");
const SECRETS = { GOOGLE_REFRESH_TOKEN: "refresh-secret-value", GOOGLE_CLIENT_ID: "client-id-value", GOOGLE_CLIENT_SECRET: "client-secret-value" };
const NAMES = { refreshToken: GOOGLE_REFRESH_TOKEN, clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET };

afterEach(() => {
  vi.unstubAllEnvs();
});

class RecordingSecrets implements SecretStore {
  readonly gets: string[] = [];
  constructor(private readonly values: Record<string, string>) {}
  async get(name: SecretName): Promise<Secret | null> {
    this.gets.push(name);
    const value = this.values[name];
    if (value === undefined) return null;
    return { name, reveal: () => value, toString: () => "[secret]", toJSON: () => "[secret]" };
  }
  async valuesForScan(): Promise<readonly string[]> {
    return Object.values(this.values);
  }
}

interface Answer {
  status: number;
  body?: unknown;
  etag?: string;
}

/** A fake HTTP client: records each request; token requests and event reads are answered by the two handlers. */
class FakeHttp {
  readonly requests: { url: URL; init: HttpRequest }[] = [];
  token: (body: URLSearchParams) => Answer = () => ({ status: 200, body: { access_token: "access-1", expires_in: 3600, scope: CALENDAR_READONLY_SCOPE } });
  events: (calendar: string, params: URLSearchParams, headers: Record<string, string>) => Answer = () => ({ status: 200, body: { items: [], nextSyncToken: "s1" } });

  readonly client: HttpClient = async (url, init) => {
    const u = new URL(url);
    this.requests.push({ url: u, init });
    let a: Answer;
    if (url === TOKEN_URL) a = this.token(new URLSearchParams(init.body));
    else {
      const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/[^/]+)?$/.exec(u.pathname);
      if (!url.startsWith(EVENTS_API) || !m) throw new Error(`unexpected request ${url}`);
      a = this.events(decodeURIComponent(m[1]!), u.searchParams, init.headers);
    }
    return {
      status: a.status,
      headers: { get: (n: string) => (n.toLowerCase() === "etag" ? (a.etag ?? null) : null) },
      text: async () => (typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {})),
    };
  };

  eventReads() {
    return this.requests.filter((r) => r.url.href.startsWith(EVENTS_API));
  }
  tokenRequests() {
    return this.requests.filter((r) => r.url.href === TOKEN_URL);
  }
}

const NOW = "2026-11-12T12:00:00.000Z";

function setup(ids: readonly string[] = [], secrets: Record<string, string> = SECRETS) {
  const clock = new FakeClock(NOW);
  const http = new FakeHttp();
  const store = new RecordingSecrets(secrets);
  const source = new GoogleCalendarSource({ http: http.client, now: () => clock.now(), secrets: store, names: NAMES, calendarIds: ids });
  return { clock, http, store, source };
}

/** The window the sync asks for at the clock's time (the sync's own syncWindow). */
const syncWindow = (clock: FakeClock) => windowAt(clock.now().getTime());

function localDay(clock: FakeClock, offset: number): string {
  const n = clock.now();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate() + offset).toISOString();
}

const timed = (id: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  id, summary: `event ${id}`, start: { dateTime: start }, end: { dateTime: end }, updated: "2026-11-01T00:00:00.000Z", ...extra,
});

/** The details of an event that says nothing beyond its title and times. */
const NO_DETAILS = { calendar: null, location: null, description: null, organizer: null, attendees: [], conference_url: null, link: null, time_zone: null };

async function errorOf(p: Promise<unknown>): Promise<string> {
  return p.then(() => "", (e: Error) => e.message);
}

describe("google-calendar: scope", () => {
  it("asks for no new scope on a refresh (the sign-in's grant stands), with the refresh token, client ID and client secret from the SecretStore", async () => {
    const { http, source, clock } = setup();
    await source.events(syncWindow(clock));
    const [token] = http.tokenRequests();
    const body = new URLSearchParams(token!.init.body);
    expect(token!.init.method).toBe("POST");
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("scope")).toBeNull();
    expect(CALENDAR_READONLY_SCOPE.endsWith("/calendar.readonly")).toBe(true);
    expect([body.get("refresh_token"), body.get("client_id"), body.get("client_secret")]).toEqual([
      SECRETS.GOOGLE_REFRESH_TOKEN, SECRETS.GOOGLE_CLIENT_ID, SECRETS.GOOGLE_CLIENT_SECRET,
    ]);
    // Every read is a GET: the source never writes.
    expect(http.eventReads().map((r) => r.init.method)).toEqual(["GET"]);
  });

  it("a token answer with any scope other than calendar.readonly or calendar.events is refused, and no event is read", async () => {
    for (const scope of [`${CALENDAR_READONLY_SCOPE} https://www.googleapis.com/auth/calendar`, `${CALENDAR_EVENTS_SCOPE} https://www.googleapis.com/auth/calendar`, "https://www.googleapis.com/auth/calendar", undefined, ""]) {
      const { http, source, clock } = setup();
      http.token = () => ({ status: 200, body: { access_token: "access-1", expires_in: 3600, scope } });
      expect(await errorOf(source.events(syncWindow(clock)))).toMatch(/scope other than exactly calendar\.readonly/);
      expect(http.eventReads()).toEqual([]);
    }
  });

  it("keeps the access token until it expires", async () => {
    const { http, source, clock } = setup();
    await source.events(syncWindow(clock));
    clock.advance(CALENDAR_SYNC_MS);
    await source.events(syncWindow(clock));
    expect(http.tokenRequests()).toHaveLength(1);
    clock.advance(3600_000);
    await source.events(syncWindow(clock));
    expect(http.tokenRequests()).toHaveLength(2);
  });
});

describe("google-calendar: the sync port (copies of the owner's local events)", () => {
  const COPY = { title: "Gym", starts_at: "2026-11-20T07:00:00.000Z", ends_at: "2026-11-20T08:00:00.000Z", all_day: false, repeats: "weekly" as const, time_zone: "Asia/Seoul" };
  const writes = (http: FakeHttp) => http.eventReads().filter((r) => r.init.method !== "GET");
  function writable(ids: readonly string[] = []) {
    const s = setup(ids);
    s.http.token = () => ({ status: 200, body: { access_token: "access-1", expires_in: 3600, scope: `${CALENDAR_EVENTS_SCOPE}` } });
    s.http.events = () => ({ status: 200, body: { id: "g1", items: [] } });
    return s;
  }

  it("a read-only grant answers not writable and makes no events call; a write is refused before any", async () => {
    const { http, source } = setup();
    expect(source.sync.label).toBe("Google Calendar");
    expect(await source.sync.writable()).toBe(false);
    expect(await errorOf(source.sync.add(COPY))).toMatch(/read-only/);
    expect(http.eventReads()).toEqual([]);
  });

  it("with calendar.events, an add, an edit and a delete each make one events call, a repeat as one recurring event", async () => {
    const { http, source } = writable();
    expect(await source.sync.writable()).toBe(true);
    expect(await source.sync.add(COPY)).toBe("g1");
    expect(writes(http).map((r) => [r.init.method, r.url.pathname])).toEqual([["POST", "/calendar/v3/calendars/primary/events"]]);
    const body = JSON.parse(writes(http)[0]!.init.body!) as Record<string, unknown>;
    expect(body).toEqual({ summary: "Gym", start: { dateTime: COPY.starts_at, timeZone: "Asia/Seoul" }, end: { dateTime: COPY.ends_at, timeZone: "Asia/Seoul" }, recurrence: ["RRULE:FREQ=WEEKLY"] });
    await source.sync.edit("g1", { ...COPY, title: "Swim" });
    await source.sync.remove("g1");
    expect(writes(http).map((r) => [r.init.method, r.url.pathname])).toEqual([
      ["POST", "/calendar/v3/calendars/primary/events"], ["PUT", "/calendar/v3/calendars/primary/events/g1"], ["DELETE", "/calendar/v3/calendars/primary/events/g1"],
    ]);
    // The access token is reused: one refresh for the four calls.
    expect(http.tokenRequests()).toHaveLength(1);
  });

  it("with several calendars, a copy goes to the first and its ID names that calendar, as the read does", async () => {
    const { http, source } = writable(["work@example.com", "home@example.com"]);
    expect(await source.sync.add({ ...COPY, repeats: "none" })).toBe("work@example.com/g1");
    await source.sync.remove("work@example.com/g1");
    expect(writes(http).map((r) => decodeURIComponent(r.url.pathname))).toEqual(["/calendar/v3/calendars/work@example.com/events", "/calendar/v3/calendars/work@example.com/events/g1"]);
  });

  it("a failed write throws its step and HTTP status, never a body or a token; a delete of a copy already gone passes", async () => {
    const { http, source } = writable();
    http.events = () => ({ status: 500, body: { error: "access-1 refresh-secret-value" } });
    const error = await errorOf(source.sync.edit("g1", COPY));
    expect(error).toBe("google-calendar: event edit failed (HTTP 500)");
    http.events = () => ({ status: 410 });
    await source.sync.remove("g1");
  });
});

describe("google-calendar: window and calendars", () => {
  it("reads the whole local days the sync's window touches (yesterday's midnight to 31 days ahead) and returns every event that overlaps that window", async () => {
    const { http, source, clock } = setup();
    const w = syncWindow(clock);
    const from = Date.parse(w.from);
    const to = Date.parse(w.to);
    const iso = (ms: number) => new Date(ms).toISOString();
    http.events = () => ({
      status: 200,
      body: {
        items: [
          timed("before", localDay(clock, -1), iso(from - 1000)),
          timed("first", iso(from - 3600_000), iso(from + 3600_000)),
          timed("far", localDay(clock, 29), iso(Date.parse(localDay(clock, 29)) + 3600_000)),
          timed("last", iso(to - 3600_000), iso(to + 3600_000)),
          timed("too-late", iso(to), iso(to + 3600_000)),
        ],
        nextSyncToken: "s1",
      },
    });
    const events = await source.events(w);
    const [read] = http.eventReads();
    expect(read!.url.searchParams.get("timeMin")).toBe(localDay(clock, -1));
    expect(read!.url.searchParams.get("timeMax")).toBe(localDay(clock, 31));
    expect(read!.url.searchParams.get("singleEvents")).toBe("true");
    expect(events.map((e) => e.id)).toEqual(["first", "far", "last"]);
    expect(events[0]).toEqual({ id: "first", title: "event first", starts_at: iso(from - 3600_000), ends_at: iso(from + 3600_000), all_day: false, updated_at: "2026-11-01T00:00:00.000Z", details: NO_DETAILS });
  });

  it("a sync asks for its window up to 30 days ahead, and a second sync on the same local day sends the sync token", async () => {
    const { store } = await newStore(new FakeClock(NOW));
    const db = (store as unknown as { db: SqlDriver }).db;
    const { http, source, clock } = setup();
    // Local noon, so the next sync 5 minutes later is on the same local day in any time zone.
    const n = clock.now();
    clock.advance(new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 12).getTime() - n.getTime());
    const ahead = timed("ahead", localDay(clock, 29), localDay(clock, 30));
    http.events = (_c, params) => ({ status: 200, body: { items: params.get("syncToken") === null ? [ahead] : [], nextSyncToken: "s2" } });
    const feeds = [{ name: "google-calendar", source }];
    await syncCalendars(db, feeds, clock.now().getTime());
    clock.advance(CALENDAR_SYNC_MS);
    await syncCalendars(db, feeds, clock.now().getTime());
    const reads = http.eventReads().map((r) => r.url.searchParams);
    expect(Date.parse(reads[0]!.get("timeMax")!)).toBeGreaterThanOrEqual(Date.parse(windowAt(clock.now().getTime()).to));
    expect(reads.map((p) => p.get("syncToken"))).toEqual([null, "s2"]);
    expect(await db.all("SELECT event_id FROM calendar_events WHERE source = 'google-calendar'")).toEqual([{ event_id: "ahead" }]);
  });

  it("an all-day event spans its local days", async () => {
    const { http, source, clock } = setup();
    const n = clock.now();
    const date = (o: number) => {
      const d = new Date(n.getFullYear(), n.getMonth(), n.getDate() + o);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    http.events = () => ({ status: 200, body: { items: [{ id: "a", summary: "off", start: { date: date(1) }, end: { date: date(2) } }] } });
    expect(await source.events(syncWindow(clock))).toEqual([{ id: "a", title: "off", starts_at: localDay(clock, 1), ends_at: localDay(clock, 2), all_day: true, updated_at: null, details: NO_DETAILS }]);
  });

  it("keeps what the same events read answers beyond the title and times as the event's details: calendar name, place, notes, people, links and time zone", async () => {
    const { http, source, clock } = setup();
    const start = localDay(clock, 1);
    const end = new Date(Date.parse(start) + 3600_000).toISOString();
    const item = timed("full", start, end, {
      start: { dateTime: start, timeZone: "America/New_York" },
      location: "Room 1", description: "<b>Agenda</b>", htmlLink: "https://calendar.google.com/calendar/event?eid=x",
      conferenceData: { entryPoints: [{ entryPointType: "phone", uri: "tel:+1" }, { entryPointType: "video", uri: "https://meet.google.com/abc" }] },
      organizer: { email: "org@example.com", displayName: "Org" },
      attendees: [
        { email: "org@example.com", displayName: "Org", responseStatus: "accepted" },
        { email: "a@example.com", responseStatus: "needsAction" },
        { email: "room@resource.calendar.google.com", displayName: "Room 1", resource: true, responseStatus: "accepted" },
      ],
    });
    http.events = () => ({ status: 200, body: { summary: "Work", timeZone: "Asia/Seoul", items: [item, timed("bad-links", start, end, { htmlLink: "javascript:alert(1)", hangoutLink: "data:x" })] } });
    const [full, bad] = await source.events(syncWindow(clock));
    expect(full!.details).toEqual({
      calendar: "Work", location: "Room 1", description: "<b>Agenda</b>",
      organizer: { name: "Org", email: "org@example.com", response: null },
      attendees: [{ name: "Org", email: "org@example.com", response: "accepted" }, { name: null, email: "a@example.com", response: "waiting" }],
      conference_url: "https://meet.google.com/abc", link: "https://calendar.google.com/calendar/event?eid=x", time_zone: "America/New_York",
    });
    // A link that is not http(s) is dropped, so the page never opens one; the calendar's zone stands in for the event's.
    expect(bad!.details).toMatchObject({ conference_url: null, link: null, time_zone: "Asia/Seoul", calendar: "Work" });
  });

  it("the source file reads no clock: it imports no clock module and calls no Date.now or new Date()", () => {
    const text = readFileSync(SOURCE_FILE, "utf8");
    expect(text).not.toMatch(/interfaces\/clock|impl\/clock/);
    expect(text).not.toMatch(/\bDate\.now\s*\(|\bnew Date\(\s*\)|\bperformance\.now\s*\(/);
  });

  it("with no calendar IDs configured, only the primary calendar is read", async () => {
    const { http, source, clock } = setup();
    await source.events(syncWindow(clock));
    expect(source.calendars).toEqual(["primary"]);
    expect(http.eventReads().map((r) => r.url.pathname)).toEqual(["/calendar/v3/calendars/primary/events"]);
  });

  it("with calendar_ids, those calendars are read instead of the primary one", async () => {
    const { http, source, clock } = setup(["work@example.com", "team#holidays"]);
    http.events = () => ({ status: 200, body: { items: [timed("e1", localDay(clock, 1), localDay(clock, 2))] } });
    const events = await source.events(syncWindow(clock));
    expect(http.eventReads().map((r) => decodeURIComponent(r.url.pathname))).toEqual([
      "/calendar/v3/calendars/work@example.com/events",
      "/calendar/v3/calendars/team#holidays/events",
    ]);
    // Event IDs stay unique within the source.
    expect(events.map((e) => e.id)).toEqual(["work@example.com/e1", "team#holidays/e1"]);
  });

  it("calendar_ids must be a list of non-empty strings", () => {
    expect(calendarIds(undefined)).toEqual([]);
    expect(calendarIds([])).toEqual([]);
    expect(calendarIds(["a", "b", "a"])).toEqual(["a", "b"]);
    for (const bad of ["primary", [""], ["  "], [1], [null], {}, null]) {
      expect(() => calendarIds(bad), JSON.stringify(bad)).toThrow(/calendar_ids must be a list of non-empty calendar ID strings/);
    }
  });
});

describe("google-calendar: sync token and ETag", () => {
  it("sends the stored sync token on the next read and applies its changes", async () => {
    const { http, source, clock } = setup();
    const t = (o: number) => localDay(clock, o);
    http.events = (_c, params) =>
      params.get("syncToken") === null
        ? { status: 200, body: { items: [timed("a", t(1), t(2)), timed("b", t(2), t(3))], nextSyncToken: "s1" } }
        : { status: 200, body: { items: [{ id: "a", status: "cancelled" }, timed("c", t(3), t(4))], nextSyncToken: "s2" } };
    expect((await source.events(syncWindow(clock))).map((e) => e.id)).toEqual(["a", "b"]);
    expect((await source.events(syncWindow(clock))).map((e) => e.id)).toEqual(["b", "c"]);
    await source.events(syncWindow(clock));
    const params = http.eventReads().map((r) => r.url.searchParams);
    expect(params.map((p) => p.get("syncToken"))).toEqual([null, "s1", "s2"]);
    // An incremental read carries no time bounds; Google refuses them beside a sync token.
    expect(params[1]!.get("timeMin")).toBeNull();
  });

  it("a 410 clears the sync token and runs a full read in the same sync", async () => {
    const { http, source, clock } = setup();
    const t = (o: number) => localDay(clock, o);
    let full = 0;
    http.events = (_c, params) => {
      if (params.get("syncToken") === "s1") return { status: 410, body: { error: "gone" } };
      full += 1;
      return { status: 200, body: { items: [timed(full === 1 ? "a" : "b", t(1), t(2))], nextSyncToken: "s1" }, etag: `"e${full}"` };
    };
    expect((await source.events(syncWindow(clock))).map((e) => e.id)).toEqual(["a"]);
    expect((await source.events(syncWindow(clock))).map((e) => e.id)).toEqual(["b"]);
    const reads = http.eventReads();
    expect(reads.map((r) => r.url.searchParams.get("syncToken"))).toEqual([null, "s1", null]);
    // The full read after the 410 sends no ETag of the refused token's answer.
    expect(reads[2]!.init.headers["if-none-match"]).toBeUndefined();
    expect(reads[2]!.url.searchParams.get("timeMin")).toBe(localDay(clock, -1));
  });

  it("sends the last answer's ETag as If-None-Match; a 304 reuses the stored events", async () => {
    const { http, source, clock } = setup();
    const t = (o: number) => localDay(clock, o);
    let n = 0;
    http.events = (_c, _p, headers) => {
      n += 1;
      if (headers["if-none-match"] === '"v1"') return { status: 304 };
      return { status: 200, body: { items: [timed("a", t(1), t(2))], nextSyncToken: "s1" }, etag: '"v1"' };
    };
    const first = await source.events(syncWindow(clock));
    const second = await source.events(syncWindow(clock));
    expect(n).toBe(2);
    expect(http.eventReads().map((r) => r.init.headers["if-none-match"])).toEqual([undefined, '"v1"']);
    expect(second).toEqual(first);
    expect(second.map((e) => e.id)).toEqual(["a"]);
  });

  it("a new day moves the window and runs a full read", async () => {
    const { http, source, clock } = setup();
    await source.events(syncWindow(clock));
    clock.advance(86_400_000);
    await source.events(syncWindow(clock));
    const second = http.eventReads()[1]!;
    expect(second.url.searchParams.get("syncToken")).toBeNull();
    expect(second.url.searchParams.get("timeMin")).toBe(localDay(clock, -1));
    expect(second.init.headers["if-none-match"]).toBeUndefined();
  });
});

describe("google-calendar: secrets and errors", () => {
  it("reads the three credentials only through the SecretStore, under their declared names", async () => {
    const { store, source, clock } = setup();
    await source.events(syncWindow(clock));
    expect([...store.gets].sort()).toEqual(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN"]);
    expect((descriptor.secrets ?? []).map((d) => d.name)).toEqual(["GOOGLE_REFRESH_TOKEN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    expect(REGISTRY.calendar.secrets["google-calendar"]!.map((d) => d.name)).toEqual(["GOOGLE_REFRESH_TOKEN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
  });

  it("a missing secret throws, naming it", async () => {
    const { source, clock, http } = setup([], { GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "y" });
    expect(await errorOf(source.events(syncWindow(clock)))).toBe("google-calendar: GOOGLE_REFRESH_TOKEN is not set in the SecretStore");
    expect(http.requests).toEqual([]);
  });

  it("errors never quote a secret value or a response body", async () => {
    const leaks = [...Object.values(SECRETS), "access-1", "BODY-MARKER"];
    const cases: ((h: FakeHttp) => void)[] = [
      (h) => (h.token = () => ({ status: 400, body: { error: "invalid_grant BODY-MARKER refresh-secret-value" } })),
      (h) => (h.token = () => ({ status: 200, body: "not json BODY-MARKER" })),
      (h) => (h.token = () => ({ status: 200, body: { scope: "BODY-MARKER", access_token: "access-1", expires_in: 3600 } })),
      (h) => (h.events = () => ({ status: 500, body: { error: "BODY-MARKER" } })),
      (h) => (h.events = () => ({ status: 403, body: "BODY-MARKER client-secret-value" })),
      (h) => (h.events = () => ({ status: 200, body: "<html>BODY-MARKER" })),
      (h) => {
        const real = h.client;
        (h as { client: HttpClient }).client = async (url, init) => {
          if (url !== TOKEN_URL) return real(url, init);
          throw new Error(`fetch failed: ${init.body ?? ""} BODY-MARKER`);
        };
      },
    ];
    for (const arrange of cases) {
      const clock = new FakeClock(NOW);
      const http = new FakeHttp();
      arrange(http);
      const source = new GoogleCalendarSource({ http: http.client, now: () => clock.now(), secrets: new RecordingSecrets(SECRETS), names: NAMES, calendarIds: [] });
      const message = await errorOf(source.events(syncWindow(clock)));
      expect(message).toMatch(/^google-calendar: /);
      for (const leak of leaks) expect(message).not.toContain(leak);
    }
  });

  it("the refresh token stays in the SecretStore: never in an agent environment, a log line or the store", async () => {
    const refresh = SECRETS.GOOGLE_REFRESH_TOKEN;
    // An agent's environment is built from scratch (G1): a token in the worker's own environment does not reach it,
    // and its name is refused as an env_allowlist or toolchain.env key.
    vi.stubEnv(GOOGLE_REFRESH_TOKEN, refresh);
    const env = buildAgentEnv({ env_allowlist: {} }, { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "harness" }, { home: "/h", claudeConfigDir: "/h/c", path: "/bin" });
    expect(Object.keys(env)).not.toContain(GOOGLE_REFRESH_TOKEN);
    expect(Object.values(env)).not.toContain(refresh);
    expect(() => buildAgentEnv({ env_allowlist: { [GOOGLE_REFRESH_TOKEN]: refresh } }, { name: "ANTHROPIC_API_KEY", value: "y" }, { home: "/h", claudeConfigDir: "/h/c", path: "/bin" })).toThrow(/G1/);
    expect(toolchainEnvKeyRefusal(GOOGLE_REFRESH_TOKEN)).toMatch(/G1/);

    // The controller's sync, through a success and failures whose answers quote the token: no log line and no
    // calendar row carries it.
    const { store } = await newStore(new FakeClock(NOW));
    const db = (store as unknown as { db: SqlDriver }).db;
    const { http, source, clock } = setup();
    const lines: string[] = [];
    const record = (msg: string, fields?: unknown) => void lines.push(`${msg} ${JSON.stringify(fields ?? {})}`);
    const log = { info: record, warn: record, error: record };
    const role = new ControllerRole({
      store, sources: [new FakeSource()], auth: new FakeAuth(), clock, config, log, scanner: cleanScanner, calendar: [{ name: "google-calendar", source }],
    });
    const step = async () => (await role.unit("calendar")).calendarStep();
    http.events = () => ({ status: 200, body: { items: [timed("a", localDay(clock, 1), localDay(clock, 2))], nextSyncToken: "s1" } });
    await step();
    http.events = () => ({ status: 401, body: `bad grant ${refresh}` });
    clock.advance(CALENDAR_SYNC_MS);
    await step();
    clock.advance(3600_000);
    http.token = () => ({ status: 400, body: { error: `invalid_grant ${refresh}` } });
    await step();
    expect(lines.length).toBeGreaterThan(0);
    const stored = JSON.stringify([await db.all("SELECT * FROM calendar_events"), await db.all("SELECT * FROM calendar_sync_state")]);
    expect(stored).toContain("token refresh failed");
    for (const text of [...lines, stored]) {
      for (const value of Object.values(SECRETS)) expect(text).not.toContain(value);
    }
  });

  it("a 400 token refresh with invalid_grant stores only that code: never Google's body or a secret value", async () => {
    const { store } = await newStore(new FakeClock(NOW));
    const db = (store as unknown as { db: SqlDriver }).db;
    const { http, source, clock } = setup();
    http.token = () => ({ status: 400, body: { error: "invalid_grant", error_description: `Token has been expired or revoked. BODY-MARKER ${SECRETS.GOOGLE_REFRESH_TOKEN}` } });
    const [out] = await syncCalendars(db, [{ name: "google-calendar", source }], clock.now().getTime());
    expect(out).toMatchObject({ ok: false, error: INVALID_GRANT });
    const rows = await db.all("SELECT error FROM calendar_sync_state WHERE source = 'google-calendar'");
    expect(rows).toEqual([{ error: "invalid_grant" }]);
    for (const leak of ["BODY-MARKER", "expired or revoked", ...Object.values(SECRETS)]) expect(JSON.stringify(rows)).not.toContain(leak);
  });

  it("a 400 token refresh with another error code keeps the plain step error", async () => {
    const { http, source, clock } = setup();
    http.token = () => ({ status: 400, body: { error: "invalid_client", error_description: "BODY-MARKER" } });
    expect(await errorOf(source.events(syncWindow(clock)))).toBe("google-calendar: token refresh failed (HTTP 400)");
  });

  it("a failed token refresh or read throws, so the sync stores the error and keeps the last events", async () => {
    const { store } = await newStore(new FakeClock(NOW));
    const db = (store as unknown as { db: SqlDriver }).db;
    const { http, source, clock } = setup();
    http.events = () => ({ status: 200, body: { items: [timed("a", localDay(clock, 1), localDay(clock, 2))], nextSyncToken: "s1" } });
    const feeds = [{ name: "google-calendar", source }];
    expect(await syncCalendars(db, feeds, clock.now().getTime())).toMatchObject([{ source: "google-calendar", ok: true }]);

    http.events = () => ({ status: 500 });
    clock.advance(CALENDAR_SYNC_MS);
    const [readFail] = await syncCalendars(db, feeds, clock.now().getTime());
    expect(readFail).toMatchObject({ ok: false, error: "google-calendar: events read of calendar primary failed (HTTP 500)" });

    clock.advance(3600_000); // the access token expires; its refresh fails
    http.token = () => ({ status: 401 });
    const [tokenFail] = await syncCalendars(db, feeds, clock.now().getTime());
    expect(tokenFail).toMatchObject({ ok: false, error: "google-calendar: token refresh failed (HTTP 401)" });

    expect(await db.all("SELECT event_id FROM calendar_events WHERE source = 'google-calendar'")).toEqual([{ event_id: "a" }]);
    expect(await db.all("SELECT error FROM calendar_sync_state WHERE source = 'google-calendar'")).toEqual([{ error: "google-calendar: token refresh failed (HTTP 401)" }]);
  });
});

describe("google-calendar: startup", () => {
  const SQLITE = { ...(JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>), store: { type: "sqlite" } };

  function root(config: Record<string, unknown>): string {
    const dir = tempDir("sf-google-calendar-");
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...config, state_dir: "state", worktrees_dir: "wt" }));
    mkdirSync(join(dir, "secrets"));
    writeFileSync(join(dir, "secrets", ".env"), "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets", ".env"));
    return dir;
  }

  it("is registered as a calendar plugin and builds from the `calendar` key with no network call", async () => {
    expect(Object.keys(REGISTRY.calendar.plugins)).toContain("google-calendar");
    const loaded = await loadConfig(root({ ...SQLITE, calendar: ["google-calendar"], calendar_ids: ["work@example.com"] }));
    const built = await build(loaded, { clock: new FakeClock(NOW), repoLookup: fakeRepoLookup });
    try {
      const [entry] = built.controller.kernel.d.calendar ?? [];
      expect(entry!.name).toBe("google-calendar");
      expect((entry!.source as GoogleCalendarSource<string>).calendars).toEqual(["work@example.com"]);
    } finally {
      await built.close();
    }
  });

  it("a calendar_ids value that is not a list of non-empty strings fails startup", async () => {
    for (const bad of ["primary", [""], [3]]) {
      const loaded = await loadConfig(root({ ...SQLITE, calendar: ["google-calendar"], calendar_ids: bad }));
      const err = await build(loaded, { clock: new FakeClock(NOW), repoLookup: fakeRepoLookup }).then((b) => b.close().then(() => ""), (e: Error) => e.message);
      expect(err).toMatch(/calendar_ids must be a list of non-empty calendar ID strings/);
    }
  });
});
