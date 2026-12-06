import { describe, expect, it } from "vitest";
import type { Timestamp } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { NewFlowStep } from "../src/interfaces/factory-store.js";
import migration from "../src/state/migrations/20261204T1900-state-flow-steps.migration.js";
import type { MigrationDb, SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Flow steps (design 08-activity, phase 1 of 3 of local-task-tk_b2536a3e): one controller_flow_steps row per page
// step a paired source posted on an opted-in host, written and read through the FactoryStore, and pruned with the
// activity events after activity.retention_days.

const ID = "20261204T1900-state-flow-steps";
const DAY = 86_400_000;
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
const step = (at: string, order: number, over: Partial<NewFlowStep> = {}): NewFlowStep => ({
  source: "chrome", url: "https://docs.example.com/form", at: at as Timestamp, action: "click", role: "button", name: "Save", order, ...over,
});

describe(ID, () => {
  it("is additive: a rerun keeps every stored step and event", async () => {
    const { store } = await newStore();
    await store.addFlowSteps([step("2026-12-04T09:00:00.000Z", 0)]);
    await store.addActivityEvents([{ source: "chrome", host: "a.com", url: "", title: "", at: "2026-12-04T09:00:00.000Z" as Timestamp }]);
    const steps = await store.db.all("SELECT * FROM controller_flow_steps");
    const events = await store.db.all("SELECT * FROM controller_activity_events");
    await migration.up(mdb(store.db));
    expect(await store.db.all("SELECT * FROM controller_flow_steps")).toEqual(steps);
    expect(await store.db.all("SELECT * FROM controller_activity_events")).toEqual(events);
  });
});

describe("flow steps in the store", () => {
  it("writes a batch at the store's time and reads the newest first, at most limit", async () => {
    const { store } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
    const stored = await store.addFlowSteps([
      step("2026-12-04T09:00:00.000Z", 0),
      step("2026-12-04T09:00:01.000Z", 1, { action: "input", role: "textbox", name: "Email" }),
      step("2026-12-04T09:00:02.000Z", 2, { action: "submit", role: "form", name: "Sign up" }),
    ]);
    expect(stored).toBe(3);
    const newest = await store.listFlowSteps(2);
    expect(newest.map((s) => s.name)).toEqual(["Sign up", "Email"]);
    expect(newest[1]).toEqual({
      seq: expect.any(Number), source: "chrome", url: "https://docs.example.com/form", at: "2026-12-04T09:00:01.000Z",
      action: "input", role: "textbox", name: "Email", order: 1, recorded_at: "2026-12-04T10:00:00.000Z",
    });
  });

  it("stores a step posted twice once, and an empty batch stores none", async () => {
    const { store } = await newStore();
    const s = step("2026-12-04T09:00:00.000Z", 3);
    expect(await store.addFlowSteps([s])).toBe(1);
    expect(await store.addFlowSteps([s])).toBe(0);
    expect(await store.addFlowSteps([])).toBe(0);
    expect(await store.listFlowSteps(10)).toHaveLength(1);
  });

  it("prunes steps older than the retention days with the events, keeping newer ones", async () => {
    const clock = new FakeClock("2026-12-04T10:00:00.000Z");
    const { store } = await newStore(clock);
    const old = new Date(clock.now().getTime() - 31 * DAY).toISOString();
    const recent = new Date(clock.now().getTime() - DAY).toISOString();
    await store.addFlowSteps([step(old, 0, { name: "Old" }), step(recent, 0, { name: "Recent" })]);
    await store.addActivityEvents([{ source: "chrome", host: "a.com", url: "", title: "", at: old as Timestamp }]);
    const counts = await store.pruneActivityEvents(30 * DAY, 500);
    expect(counts).toMatchObject({ controller_activity_events: 1, controller_flow_steps: 1 });
    expect((await store.listFlowSteps(10)).map((s) => s.name)).toEqual(["Recent"]);
    expect(await store.listActivityEvents(10)).toEqual([]);
  });
});
