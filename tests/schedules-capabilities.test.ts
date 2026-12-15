import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Timestamp, UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { SCHEDULES } from "../src/api/capabilities/schedules.js";
import { REGISTRY } from "../src/api/index.js";
import { newStore } from "./helpers/store.js";

// The schedules capabilities (design 08-schedules-manage): the handlers live in src/api/capabilities/schedules.ts and
// answer as the routes did. Fakes only: a real in-memory store, a fake owner check, no model, no network.

const OWNER = "local:owner" as UserId;
const NOW = "2026-11-23T09:00:00.000Z";
const ROOT = join(import.meta.dirname, "..");
const cap = (id: string) => SCHEDULES.find((c) => c.id === id)!;

async function setup(as: UserId = OWNER) {
  const { store } = await newStore(new FakeClock(NOW));
  await store.addSchedule({ id: "sch_1", title: "Daily", cadence: { kind: "daily", spec: "09:00" }, zone: "UTC", created_by: OWNER, created_at: NOW as Timestamp, next_due_at: "2026-11-24T09:00:00.000Z" as Timestamp });
  const calls: string[] = [];
  const spied = new Proxy(store, { get: (t, k, r) => (typeof k === "string" && k !== "getOwner" ? (calls.push(k), Reflect.get(t, k, r)) : k === "getOwner" ? async () => OWNER : Reflect.get(t, k, r)) });
  const d = {
    store: spied, clock: new FakeClock(NOW),
    pauses: { principal: async () => as, authorize: async () => ({ allow: true }), log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } },
  };
  const ctx = { d, now: new Date(NOW) } as never;
  /** The call as the registry makes it: the input parsed first (a bad one is a 400), then the run. */
  const call = async (id: string, body: unknown) => {
    const c = cap(id);
    const parsed = c.input.parse(body);
    if (!parsed.ok) return { status: 400, value: { error: parsed.error } };
    const r = (await c.run(ctx, parsed.value)) as { status?: number; error?: string };
    return r.status !== undefined && r.error !== undefined ? { status: r.status, value: { error: r.error } } : { status: 200, value: r };
  };
  return { store, call, calls };
}

describe("schedules.enable", () => {
  it("is a registered owner write at POST /api/v1/schedules/enable with id and enabled", () => {
    const c = REGISTRY.capabilities.find((x) => x.id === "schedules.enable")!;
    expect(c).toMatchObject({ permission: "owner", method: "POST", path: "/api/v1/schedules/enable" });
    expect(c.input.parse({ id: "sch_1", enabled: true }).ok).toBe(true);
    expect(c.input.parse({ id: "sch_1" }).ok).toBe(false);
    expect(c.input.parse({ id: "sch_1", enabled: "yes" }).ok).toBe(false);
    expect(c.input.parse({ enabled: true }).ok).toBe(false);
  });

  it("pauses for false and resumes for true", async () => {
    const s = await setup();
    const off = await s.call("schedules.enable", { id: "sch_1", enabled: false });
    expect(off.status).toBe(200);
    expect((await s.store.listSchedules({ check_pages: true })).find((x) => x.id === "sch_1")?.next_due_at).toBeNull();
    const on = await s.call("schedules.enable", { id: "sch_1", enabled: true });
    expect(on.status).toBe(200);
    expect((await s.store.listSchedules({ check_pages: true })).find((x) => x.id === "sch_1")?.next_due_at).not.toBeNull();
  });

  it("answers a refusal of the core as 409", async () => {
    const s = await setup();
    await s.call("schedules.enable", { id: "sch_1", enabled: false });
    const r = await s.call("schedules.enable", { id: "sch_1", enabled: false });
    expect(r.status).toBe(409);
  });

  it("is the only on/off write: pause and resume are not declared", () => {
    expect(SCHEDULES.map((c) => c.id)).not.toContain("schedules.pause");
    expect(SCHEDULES.map((c) => c.id)).not.toContain("schedules.resume");
  });
});

describe("every schedules.* capability", () => {
  const writes = SCHEDULES.filter((c) => c.permission === "owner");

  it("answers a body that is not an object, has an unknown field or a wrong type with 400, before any store call", async () => {
    const s = await setup(); // one store for every call: each is refused before the store is read
    for (const c of SCHEDULES.filter((x) => x.method === "POST")) {
      for (const body of [null, [], "x", { id: 5, words: 5, enabled: "x" }, { id: "sch_1", words: "w", enabled: true, nope: 1 }]) {
        const before = s.calls.length;
        expect((await s.call(c.id, body)).status, `${c.id} ${JSON.stringify(body)}`).toBe(400);
        expect(s.calls.length).toBe(before);
      }
    }
  });

  it("answers a caller who is not the owner with 403", async () => {
    expect(writes.map((c) => c.id)).toContain("schedules.enable");
    const s = await setup("local:other" as UserId);
    for (const c of writes) {
      const body = c.id === "schedules.draft" ? { words: "daily" } : c.id === "schedules.enable" ? { id: "sch_1", enabled: true } : c.id === "schedules.add" || c.id === "schedules.edit" ? { id: "sch_1", title: "t" } : { id: "sch_1" };
      expect((await s.call(c.id, body)).status, c.id).toBe(403);
    }
  });

  it("answers a delete of an unknown ID with 404 and keeps the known one", async () => {
    const s = await setup();
    expect((await s.call("schedules.delete", { id: "sch_nope" })).status).toBe(404);
    expect((await s.call("schedules.delete", { id: "sch_1" })).status).toBe(200);
  });
});

describe("the routes file is gone", () => {
  it("src/ui/schedules-api.ts does not exist and nothing imports it", () => {
    expect(existsSync(join(ROOT, "src/ui/schedules-api.ts"))).toBe(false);
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return n === "node_modules" || n === "dist" ? [] : statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|mjs)$/.test(n) ? [p] : [];
    });
    const needle = ["ui", "schedules-api"].join("/");
    const importers = ["src", "tests", "web/src", "scripts"].flatMap((d) => walk(join(ROOT, d))).filter((f) => readFileSync(f, "utf8").split("\n").some((l) => /\b(import|from)\b/.test(l) && l.includes(needle)));
    expect(importers).toEqual([]);
  });

  it("the generated client and the OpenAPI file list schedules.enable", () => {
    expect(readFileSync(join(ROOT, "web/src/api/generated.ts"), "utf8")).toContain("schedulesEnable");
    expect(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")).toContain("/api/v1/schedules/enable");
  });
});
