import { describe, expect, it } from "vitest";
import { STEPS, TABLE, setup } from "./helpers/automation-pending-runs.js";

describe("pending automation runs in the store", () => {
  it("queues one pending run per held write", async () => {
    const { store } = await setup();
    const first = await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect(first).toMatchObject({ created: true, run: { held_id: "hw_1", steps: STEPS, status: "pending", reason: null, claimed_at: null, created_at: "2026-12-05T10:00:00.000Z" } });
    const again = await store.enqueuePendingRun({ held_id: "hw_1", steps: [] });
    expect(again).toEqual({ created: false, run: first.run });
  });

  it("claims the oldest pending run with one conditional update, so two workers cannot claim the same run", async () => {
    const { store, clock } = await setup();
    const a = (await store.enqueuePendingRun({ held_id: "hw_a", steps: STEPS })).run;
    clock.advance(1000);
    const b = (await store.enqueuePendingRun({ held_id: "hw_b", steps: STEPS })).run;
    clock.advance(1000);

    const [one, two, three] = await Promise.all([store.claimPendingRun("browser"), store.claimPendingRun("other"), store.claimPendingRun("third")]);
    const claimed = [one, two, three].filter((r) => r !== null);
    expect(claimed.map((r) => r!.id).sort()).toEqual([a.id, b.id].sort());
    expect(new Set(claimed.map((r) => r!.id)).size).toBe(claimed.length);
    expect([one, two, three]).toContain(null);
    for (const r of claimed) expect(r).toMatchObject({ status: "claimed", claimed_at: "2026-12-05T10:00:02.000Z" });
    expect(await store.claimPendingRun("browser")).toBeNull();
  });

  it("claims in queue order", async () => {
    const { store, clock } = await setup();
    const a = (await store.enqueuePendingRun({ held_id: "hw_a", steps: STEPS })).run;
    clock.advance(1000);
    const b = (await store.enqueuePendingRun({ held_id: "hw_b", steps: STEPS })).run;
    expect((await store.claimPendingRun("browser"))?.id).toBe(a.id);
    expect((await store.claimPendingRun("browser"))).toMatchObject({ id: b.id, claimed_by: "browser" });
  });

  it("claims only a run queued within the last 30 seconds; an older pending run finishes failed in the same claim", async () => {
    const { store, clock } = await setup();
    const old = (await store.enqueuePendingRun({ held_id: "hw_old", steps: STEPS })).run;
    await store.db.run(`UPDATE ${TABLE} SET typed_values = '{"1":"x"}' WHERE id = ?`, [old.id]);
    clock.advance(20_000);
    const edge = (await store.enqueuePendingRun({ held_id: "hw_edge", steps: STEPS })).run;
    clock.advance(10_001);
    expect(await store.claimPendingRun("browser")).toMatchObject({ id: edge.id, status: "claimed" });
    const [row] = await store.db.all(`SELECT status, reason, finished_at, claimed_by, typed_values FROM ${TABLE} WHERE id = ?`, [old.id]);
    expect(row).toEqual({ status: "failed", reason: "no extension claimed this run within 30 seconds", finished_at: "2026-12-05T10:00:30.001Z", claimed_by: null, typed_values: null });
    expect(await store.claimPendingRun("browser")).toBeNull();
  });

  it("claims a run queued exactly 30 seconds ago", async () => {
    const { store, clock } = await setup();
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    clock.advance(30_000);
    expect((await store.claimPendingRun("browser"))?.id).toBe(run.id);
  });

  it("finishes a claimed run once: a second finish of the same run is refused", async () => {
    const { store, clock } = await setup();
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    expect(await store.finishPendingRun({ id: run.id, status: "done", reason: "ran" })).toBe(false);
    await store.claimPendingRun("browser");
    clock.advance(5000);
    expect(await store.finishPendingRun({ id: run.id, status: "failed", reason: "step 1: no such button" })).toBe(true);
    expect(await store.finishPendingRun({ id: run.id, status: "done", reason: "ran" })).toBe(false);
    expect(await store.finishPendingRun({ id: "apr_unknown", status: "done", reason: "ran" })).toBe(false);
    const [row] = await store.db.all(`SELECT status, reason, finished_at FROM ${TABLE} WHERE id = ?`, [run.id]);
    expect(row).toEqual({ status: "failed", reason: "step 1: no such button", finished_at: "2026-12-05T10:00:05.000Z" });
  });
});
