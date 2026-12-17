// The CLI's schedule writes through the registry (design 08-schedules-manage): runScheduleCommand hands a write to the
// writer it is given, and without one keeps the store route. Fakes only: a fake writer, an in-memory store, no service.

import { describe, expect, it } from "vitest";
import { SCHEDULES } from "../src/api/capabilities/schedules.js";
import type { ScheduleWrite, ScheduleWriter } from "../src/core/schedule.js";
import type { Timestamp } from "../src/shared/types.js";
import { ADD, OWNER, setup, stored } from "./helpers/schedule-cli.js";

const FAKE = { id: "sch_fb", title: "Feedback", cadence: { kind: "daily", spec: "09:00" }, zone: "UTC", created_by: OWNER, created_at: "2026-11-22T12:00:00.000Z", next_due_at: null } as never;

function recorder(answer: Awaited<ReturnType<ScheduleWriter>> = { ok: true, schedule: FAKE }) {
  const calls: { verb: ScheduleWrite; id: string }[] = [];
  const scheduleWriter: ScheduleWriter = async (verb, id) => (calls.push({ verb, id }), answer);
  return { calls, scheduleWriter };
}

describe("factory schedule with a writer", () => {
  it("hands add, edit, pause, resume, run and delete to the writer and never writes the store", async () => {
    const w = recorder();
    const { cli, store } = await setup({ scheduleWriter: w.scheduleWriter });
    const args = { add: ADD, edit: ["edit", "sch_fb", "--title", "New"], pause: ["pause", "sch_fb"], resume: ["resume", "sch_fb"], run: ["run", "sch_fb"], delete: ["delete", "sch_fb"] };
    for (const [verb, a] of Object.entries(args)) expect((await cli(a)).code, verb).toBe(0);
    expect(w.calls.map((c) => c.verb)).toEqual(["add", "edit", "pause", "resume", "run", "delete"]);
    expect(w.calls.every((c) => c.id === "sch_fb")).toBe(true);
    expect(await stored(store)).toBeUndefined();
  });

  it("prints the same lines as the store route, and a refusal as before", async () => {
    const ok = await (await setup({ scheduleWriter: recorder().scheduleWriter })).cli(["pause", "sch_fb"]);
    expect(ok.lines[0]).toMatch(/^paused sch_fb\tFeedback\t/);
    const refused = await (await setup({ scheduleWriter: recorder({ ok: false, problem: "already paused" }).scheduleWriter })).cli(["pause", "sch_fb"]);
    expect(refused).toEqual({ code: 1, lines: ["schedule pause sch_fb refused: already paused"] });
  });

  it("reads list and runs from the store, not the writer", async () => {
    const w = recorder();
    const { cli, store } = await setup({ scheduleWriter: w.scheduleWriter });
    await store.addSchedule({ id: "sch_fb", title: "Feedback", cadence: { kind: "daily", spec: "09:00" }, zone: "UTC", created_by: OWNER, created_at: "2026-11-22T12:00:00.000Z" as Timestamp, next_due_at: null });
    expect((await cli(["list"])).code).toBe(0);
    expect((await cli(["runs", "sch_fb"])).code).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it("keeps the store route without a writer", async () => {
    const { cli, store } = await setup();
    expect((await cli(ADD)).lines[0]).toMatch(/^added sch_fb\t/);
    expect(await stored(store)).toBeDefined();
  });
});

describe("schedules.add and schedules.edit grants", () => {
  const cap = (id: string) => SCHEDULES.find((c) => c.id === id)!;

  it("accept a list of strings and refuse anything else", () => {
    for (const id of ["schedules.add", "schedules.edit"]) {
      expect(cap(id).input.parse({ id: "sch_fb", grants: ["notes", "browser=http://localhost:5173/"] }).ok, id).toBe(true);
      expect(cap(id).input.parse({ id: "sch_fb", grants: "notes" }).ok, id).toBe(false);
      expect(cap(id).input.parse({ id: "sch_fb", grants: [1] }).ok, id).toBe(false);
    }
  });

  it("reach the stored feedback schedule through the capability", async () => {
    const { store } = await setup();
    const c = cap("schedules.add");
    const body = { id: "sch_g", title: "Grants", cadence: "daily", spec: "09:00", zone: "UTC", action: "feedback", body: "Look around", grants: ["notes"] };
    const parsed = c.input.parse(body);
    expect(parsed.ok).toBe(true);
    const owned = new Proxy(store, { get: (t, k, r) => (k === "getOwner" ? async () => OWNER : Reflect.get(t, k, r)) });
    const d = { store: owned, clock: { now: () => new Date("2026-11-22T12:00:00.000Z") }, pauses: { principal: async () => OWNER, authorize: async () => ({ allow: true }), log: { info() {}, warn() {}, error() {}, debug() {} } } };
    const r = (await c.run({ d, now: new Date("2026-11-22T12:00:00.000Z") } as never, (parsed as unknown as { value: never }).value)) as { error?: string };
    expect(r.error).toBeUndefined();
    const s = (await store.listSchedules()).find((x) => x.id === "sch_g");
    expect(JSON.stringify(s?.action)).toContain("notes");
  });
});
