// The owner's appearance (design 08-settings, 09-dashboard-shell; phase 2 of 3 of the Themes feature): one settable
// key `appearance` (mode, theme, see_through), read by appearance.read and set by appearance.write, both declared once
// in src/api/capabilities/appearance.ts and served through the registry.

import { describe, expect, it } from "vitest";
import { DECLARATIONS } from "../src/api/index.js";
import { OWNER_KEYS, SETTABLE_DEFAULTS, parseSettable } from "../src/core/settings.js";
import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const PATH = "/api/v1/appearance";
const DEFAULT = { mode: "system", theme: "gongbang", see_through: false };

async function deps(actor = true) {
  const clock = new FakeClock("2026-12-12T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner("local:owner" as UserId);
  const pauses: UiPauses = {
    principal: async () => "local:owner" as UserId, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent,
  };
  const d: PauseDeps = {
    store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses,
    ...(actor && { commands: { actor: "local:owner" as UserId, source: "environment" as const, token: pauses.csrfToken } }),
  };
  const req = (method: "GET" | "POST", body?: unknown) => respond(d, {
    method, url: PATH, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: body === undefined ? "" : JSON.stringify(body),
  });
  const json = (r: Awaited<ReturnType<typeof req>>) => JSON.parse(String(r.body)) as Record<string, unknown>;
  const stored = async () => (await store.listSettingOverrides()).filter((o) => o.key === "appearance");
  return { req, json, stored };
}

describe("the appearance setting", () => {
  it("is one owner-only settable key, System, gongbang and solid by default", () => {
    expect(SETTABLE_KEYS).toContain("appearance");
    expect(OWNER_KEYS).toContain("appearance");
    expect(SETTABLE_DEFAULTS.appearance).toEqual(DEFAULT);
  });

  it("parses mode, theme and see_through, and refuses an unknown value, a missing or extra field, or a non-object", () => {
    expect(parseSettable("appearance", { mode: "dark", theme: "rose-pine", see_through: true })).toEqual({ mode: "dark", theme: "rose-pine", see_through: true });
    for (const bad of [{ ...DEFAULT, mode: "auto" }, { ...DEFAULT, theme: "solarized" }, { ...DEFAULT, see_through: "yes" }, { mode: "dark" }, { ...DEFAULT, x: 1 }, [], "nord", null]) {
      expect(() => parseSettable("appearance", bad), JSON.stringify(bad)).toThrow(/appearance must be/);
    }
  });
});

describe("appearance.read and appearance.write", () => {
  it("are declared once: GET read and POST owner on one path", () => {
    expect(DECLARATIONS.filter((c) => c.id === "appearance.read")).toMatchObject([{ method: "GET", permission: "read", path: PATH }]);
    expect(DECLARATIONS.filter((c) => c.id === "appearance.write")).toMatchObject([{ method: "POST", permission: "owner", path: PATH }]);
  });

  it("reads the default until a choice is saved", async () => {
    const { req, json } = await deps();
    const r = await req("GET");
    expect(r.status).toBe(200);
    expect(json(r)).toEqual(DEFAULT);
  });

  it("sets the fields it names, keeps the rest, and the choice survives a new read", async () => {
    const { req, json, stored } = await deps();
    expect(json(await req("POST", { theme: "nord" }))).toEqual({ ...DEFAULT, theme: "nord" });
    expect(json(await req("POST", { mode: "dark", see_through: true }))).toEqual({ mode: "dark", theme: "nord", see_through: true });
    expect(json(await req("GET"))).toEqual({ mode: "dark", theme: "nord", see_through: true });
    expect((await stored()).map((o) => [JSON.parse(o.value), o.set_by])).toEqual([[{ mode: "dark", theme: "nord", see_through: true }, "local:owner"]]);
  });

  it("answers 400 for an unknown mode or theme and 503 with no acting user, storing nothing", async () => {
    const owner = await deps();
    for (const body of [{ mode: "auto" }, { theme: "solarized" }]) expect((await owner.req("POST", body)).status, JSON.stringify(body)).toBe(400);
    expect(await owner.stored()).toEqual([]);
    const other = await deps(false);
    expect((await other.req("POST", { theme: "nord" })).status).toBe(503);
    expect(await other.stored()).toEqual([]);
  });
});
