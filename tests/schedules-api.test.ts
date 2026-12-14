import { describe, expect, it } from "vitest";
import type { Timestamp, UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { SCHEDULES } from "../src/api/capabilities/schedules.js";
import { createSchedule } from "../src/core/schedule.js";
import { readScheduleRuns, readScheduleTemplates } from "../src/api/capabilities/schedules.js";
import { newStore } from "./helpers/store.js";

// The schedules runs read over the real store (design 09-dashboard-schedules): each run carries `transcript`, the
// href of its claim's stored Activity ref when that ref is a run's transcript, else null.

const DUE = "2026-11-23T09:00:00.000Z" as Timestamp;

describe("GET /api/v1/schedules/runs transcript", () => {
  it("matches a run to its own claim's Activity row, and is null while the claim's ref is the run list", async () => {
    const { store } = await newStore(new FakeClock("2026-11-23T09:00:01.000Z"));
    await store.addSchedule({ id: "sch_1", title: "Daily", cadence: { kind: "daily", spec: "09:00" }, zone: "UTC", created_by: "local:owner" as UserId, created_at: "2026-11-22T12:00:00.000Z" as Timestamp, next_due_at: DUE });
    expect(await store.claimScheduleOccurrence({ schedule_id: "sch_1", occurrence_at: DUE, next_due_at: "2026-11-24T09:00:00.000Z" as Timestamp, outcome: "fired" })).not.toBeNull();
    const read = async () => ((await readScheduleRuns({ store }, "sch_1")).value as { runs: { transcript: string | null; recorded_at: string }[] }).runs;
    const [run] = await read();
    expect(run!.transcript).toBeNull();
    // The claim's row is the one with the schedule as subject at the run's recorded time: a transcript ref on it gives the link.
    const [claim] = await store.listActivity({ kind: "schedule_run" });
    expect(String(claim!.at)).toBe(run!.recorded_at);
    await store.db.run("UPDATE controller_activity SET ref = ? WHERE seq = ?", ["/api/v1/items/wi_1/runs/run_1/transcript", claim!.seq]);
    expect((await read())[0]!.transcript).toBe("/app/items/wi_1/runs/run_1");
  });
});

describe("GET /api/v1/schedules/templates", () => {
  interface Template { title: string; cadence: string; spec: string; action: string; body: string }
  const templates = () => (readScheduleTemplates().value as { templates: Template[] }).templates;

  it("answers the three ready-made schedules with the cadence, time and text the owner's decision sets", () => {
    expect(readScheduleTemplates()).toEqual({ status: 200, value: { templates: [
      { title: "Nightly check", cadence: "daily", spec: "21:00", action: "agent", body: "Read the project's code and tests. Say what looks broken or untested and the likely cause. Change nothing." },
      { title: "Weekly brief", cadence: "weekly", spec: "mon 08:00", action: "agent", body: "Read the project's docs and code. Write one page: what the project does now, what looks unfinished, and the one thing you would do next." },
      { title: "Feedback review", cadence: "weekly", spec: "fri 16:00", action: "feedback", body: "Read the code and the list of recent tasks. Find problems that come up more than once and suggest a task for each." },
    ] } });
  });

  it("each one is stored as it is by schedule add, under the default token limit", async () => {
    const now = new Date("2026-12-14T00:00:00.000Z");
    const { store } = await newStore(new FakeClock(now.toISOString()));
    for (const fields of templates()) {
      const r = await createSchedule(store, fields.title, { ...fields, zone: "Asia/Seoul" } as Parameters<typeof createSchedule>[2], "local:owner" as UserId, now);
      expect(r.ok ? r.schedule.token_cap : r.problem).toBeNull();
    }
  });

  it("is declared as the read schedules.templates, and its run answers the handler's list", async () => {
    const c = SCHEDULES.find((x) => x.id === "schedules.templates")!;
    expect([c.method, c.path, c.permission]).toEqual(["GET", "/api/v1/schedules/templates", "read"]);
    expect(await c.run({ d: {} } as never, {} as never)).toEqual({ templates: templates() });
  });
});
