import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIVITY_DEFAULTS, type ActivityConfig, type FactoryConfig, activityConfig } from "../src/core/config.js";
import setting from "../src/controller/settings/activity-retention-days.setting.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore, NewActivityEvent } from "../src/interfaces/factory-store.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// Activity events (design 08-activity, phase 1 of 2 of local-task-tk_eae21a62): one controller_activity_events row per
// event an ActivitySource posted, created by its migration and written and read only through the FactoryStore; the
// daily retention pass deletes the events older than activity.retention_days (default 30).

const DAY = 86_400_000;
const TABLE = "controller_activity_events";

const event = (at: string, host = "example.com", n = 1): NewActivityEvent => ({ source: "fake", host, url: `https://${host}/p${n}`, title: `page ${n}`, at: at as NewActivityEvent["at"] });

function controller(store: FactoryStore, clock: FakeClock, activity?: ActivityConfig) {
  const cfg: FactoryConfig = { ...config, ...(activity ? { activity } : {}) };
  return new ControllerRole({ store, auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner, replica_id: "replica-a" });
}

describe("activity events: the table and its migration", () => {
  it("a state migration creates controller_activity_events, and a migrated store lists it", async () => {
    const dir = join(import.meta.dirname, "..", "src", "state", "migrations");
    const file = readdirSync(dir).find((f) => f.endsWith("-state-activity-events.migration.ts"));
    expect(file).toBeDefined();
    const migration = (await import(join(dir, file!))).default as { tables: readonly string[] };
    expect(migration.tables).toContain(TABLE);
    const { store } = await newStore();
    expect((await store.listTables()).map((t) => t.name)).toContain(TABLE);
  });
});

describe("activity events: the store", () => {
  it("stores posted events and lists them newest first, up to the limit", async () => {
    const { store, clock } = await newStore();
    const t = clock.now().getTime();
    expect(await store.addActivityEvents([event(new Date(t - 2000).toISOString(), "a.com", 1), event(new Date(t - 1000).toISOString(), "b.com", 2)])).toBe(2);
    const all = await store.listActivityEvents(10);
    expect(all.map((e) => e.host)).toEqual(["b.com", "a.com"]);
    expect(all[0]).toMatchObject({ source: "fake", url: "https://b.com/p2", title: "page 2", recorded_at: clock.now().toISOString() });
    expect((await store.listActivityEvents(1)).map((e) => e.host)).toEqual(["b.com"]);
  });

  it("stores the same event once when a source posts it twice", async () => {
    const { store, clock } = await newStore();
    const e = event(clock.now().toISOString());
    expect(await store.addActivityEvents([e])).toBe(1);
    expect(await store.addActivityEvents([e])).toBe(0);
    expect(await store.listActivityEvents(10)).toHaveLength(1);
  });

  it("clears every event and says how many it deleted", async () => {
    const { store, clock } = await newStore();
    await store.addActivityEvents([event(clock.now().toISOString(), "a.com"), event(clock.now().toISOString(), "b.com")]);
    expect(await store.clearActivityEvents()).toBe(2);
    expect(await store.listActivityEvents(10)).toEqual([]);
    expect(await store.clearActivityEvents()).toBe(0);
  });
});

describe("activity events: retention", () => {
  it("activity.retention_days defaults to 30, as its setting file says", () => {
    expect(ACTIVITY_DEFAULTS.retention_days).toBe(30);
    expect(activityConfig(undefined).retention_days).toBe(30);
    expect(setting).toMatchObject({ key: "activity.retention_days", owner: "controller", type: "integer", default: 30 });
  });

  it("reads activity.retention_days, skip_hosts and allow_hosts, and refuses a bad value", () => {
    expect(activityConfig({ retention_days: 7, skip_hosts: ["Bank.com"], allow_hosts: [] })).toEqual({ retention_days: 7, skip_hosts: ["bank.com"], allow_hosts: [] });
    expect(() => activityConfig({ retention_days: -1 })).toThrow(/activity.retention_days/);
    expect(() => activityConfig({ skip_hosts: "bank.com" })).toThrow(/activity.skip_hosts/);
    expect(() => activityConfig([])).toThrow(/activity must be an object/);
  });

  it("the retention pass deletes events older than 30 days by default and keeps younger ones", async () => {
    const { store, clock } = await newStore();
    const t = clock.now().getTime();
    await store.addActivityEvents([event(new Date(t).toISOString(), "old.com"), event(new Date(t + 5 * DAY).toISOString(), "young.com")]);
    clock.advance(33 * DAY);
    await controller(store, clock).tickRetention();
    expect((await store.listActivityEvents(10)).map((e) => e.host)).toEqual(["young.com"]);
  });

  it("follows a configured activity.retention_days, and 0 keeps every event", async () => {
    const { store, clock } = await newStore();
    await store.addActivityEvents([event(clock.now().toISOString(), "a.com")]);
    clock.advance(10 * DAY);
    await controller(store, clock, { ...ACTIVITY_DEFAULTS, retention_days: 0 }).tickRetention();
    expect(await store.listActivityEvents(10)).toHaveLength(1);
    clock.advance(DAY); // the next UTC day, so the pass runs again
    await controller(store, clock, { ...ACTIVITY_DEFAULTS, retention_days: 7 }).tickRetention();
    expect(await store.listActivityEvents(10)).toEqual([]);
  });
});
