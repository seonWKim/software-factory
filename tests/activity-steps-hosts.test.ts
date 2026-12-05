// The opt-in host list for page steps (design 08-activity, phase 1 of 3 of local-task-tk_b2536a3e): the owner-only
// settable key activity.steps_hosts, empty by default, read by settings.steps-hosts and replaced by
// settings.set-steps-hosts, both declared once in src/api/capabilities/settings.ts and served through the registry.

import { describe, expect, it } from "vitest";
import { SETTINGS } from "../src/api/capabilities/settings.js";
import { DECLARATIONS } from "../src/api/index.js";
import { OWNER_KEYS, SETTABLE_DEFAULTS, parseSettable } from "../src/core/settings.js"; import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { effectiveGlobal, newCsrfToken } from "../src/ui/settings-api.js";
import { GROUP_KEYS } from "../web/src/views/settings/advanced-groups.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const PATH = "/api/v1/settings/steps-hosts";
const KEY = "activity.steps_hosts";

async function deps(owner = true) {
  const clock = new FakeClock("2026-12-04T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner("local:owner" as UserId);
  const pauses: UiPauses = {
    principal: async () => (owner ? "local:owner" : "local:other") as UserId,
    authorize: async () => (owner ? { allow: true } : { allow: false, reason: "Only the owner." }), csrfToken: newCsrfToken(), log: silent,
  };
  const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses };
  const req = (method: "GET" | "POST", body?: unknown) => respond(d, {
    method, url: PATH, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: body === undefined ? "" : JSON.stringify(body),
  });
  const json = (r: Awaited<ReturnType<typeof req>>) => JSON.parse(String(r.body)) as Record<string, unknown>;
  return { store, req, json };
}

describe("the activity.steps_hosts setting", () => {
  it("is settable, owner-only and empty by default", () => {
    expect(SETTABLE_KEYS).toContain(KEY);
    expect(OWNER_KEYS).toContain(KEY);
    expect(SETTABLE_DEFAULTS[KEY]).toEqual([]);
  });

  it("parses a list of host names to lower case, and refuses a URL, a blank, a repeat or a non-list", () => {
    expect(parseSettable(KEY, [" Docs.Example.com ", "app.test"])).toEqual(["docs.example.com", "app.test"]);
    expect(parseSettable(KEY, [])).toEqual([]);
    for (const bad of [["https://a.com/x"], [""], ["a.com", "A.com"], ["a b"], "a.com", [1]]) expect(() => parseSettable(KEY, bad), JSON.stringify(bad)).toThrow(/activity\.steps_hosts/);
  });
});

describe("the activity.steps_scope setting", () => {
  const SCOPE = "activity.steps_scope";
  it("is settable, owner-only, listed by default, and an unset key reads as listed", async () => {
    expect(SETTABLE_KEYS).toContain(SCOPE);
    expect(SETTABLE_KEYS.indexOf(SCOPE)).toBeGreaterThan(SETTABLE_KEYS.indexOf(KEY));
    expect(OWNER_KEYS).toContain(SCOPE);
    expect(SETTABLE_DEFAULTS[SCOPE]).toBe("listed");
    const { store } = await deps();
    expect((await effectiveGlobal({ store } as never, SCOPE)).value).toBe("listed");
  });

  it("takes all or listed and refuses any other value, naming the key", () => {
    expect(parseSettable(SCOPE, "all")).toBe("all");
    expect(parseSettable(SCOPE, "listed")).toBe("listed");
    for (const bad of ["ALL", "", "none", null, 1, ["all"]]) expect(() => parseSettable(SCOPE, bad), JSON.stringify(bad)).toThrow(/activity\.steps_scope/);
  });

  it("is listed in the Settings group that holds activity.steps_hosts", () => {
    const group = Object.values(GROUP_KEYS).find((keys) => keys.includes(KEY));
    expect(group).toContain(SCOPE);
  });
});

describe("settings.steps-hosts and settings.set-steps-hosts", () => {
  it("are declared once in the settings capabilities: GET read and POST owner on one path", () => {
    expect(SETTINGS.find((c) => c.id === "settings.steps-hosts")).toMatchObject({ method: "GET", permission: "read", path: PATH });
    expect(SETTINGS.find((c) => c.id === "settings.set-steps-hosts")).toMatchObject({ method: "POST", permission: "owner", path: PATH });
    const ids = DECLARATIONS.map((c) => c.id);
    expect(ids.filter((id) => id === "settings.steps-hosts")).toHaveLength(1);
    expect(ids.filter((id) => id === "settings.set-steps-hosts")).toHaveLength(1);
  });

  it("reads an empty list by default", async () => {
    const { req, json } = await deps();
    const r = await req("GET");
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ hosts: [] });
  });

  it("stores the owner's list lower case as the setting and reads it back", async () => {
    const { store, req, json } = await deps();
    const r = await req("POST", { hosts: ["Docs.Example.com", "app.test"] });
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ hosts: ["docs.example.com", "app.test"] });
    expect(json(await req("GET"))).toEqual({ hosts: ["docs.example.com", "app.test"] });
    expect((await store.listSettingOverrides()).find((o) => o.key === KEY)).toMatchObject({ value: JSON.stringify(["docs.example.com", "app.test"]) });
    expect(json(await req("POST", { hosts: [] }))).toEqual({ hosts: [] });
  });

  it("answers 400 for a bad list and 403 for anyone but the owner, storing nothing", async () => {
    const owner = await deps();
    const bad = await owner.req("POST", { hosts: ["https://a.com/x"] });
    expect(bad.status).toBe(400);
    expect(owner.json(bad).error).toMatch(/host names/);
    expect((await owner.store.listSettingOverrides()).some((o) => o.key === KEY)).toBe(false);

    const other = await deps(false);
    expect((await other.req("POST", { hosts: ["a.com"] })).status).toBe(403);
    expect((await other.store.listSettingOverrides()).some((o) => o.key === KEY)).toBe(false);
  });
});
