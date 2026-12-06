import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Run, RunResume, WorkerId } from "../src/shared/types.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
// The pause part of the FactoryStore contract (design §5 Pause), on SQLite (the only backend).
import { claim, claimRequested, claimer, request } from "./helpers/bus-claim.js";
import { BACKENDS, issue, system } from "./helpers/store.js";

const LEASE = 60_000;
const BY = "github:1";
const RESUME: RunResume = { host: "h1", folder: "sbx_1", base_sha: "base", start_sha: "s0", head: "h9", bundle: "bundles/x" };
const wid = (n: number) => `h1:100:${n}` as WorkerId;
/** Worker `n`'s bus claim of `kinds`, for runs already requested. */
const claimAs = (store: FactoryStore, clock: FakeClock, n: number, kinds: Run["kind"][], workers?: number) =>
  claim(claimer(store as SqlFactoryStore, clock, wid(n)), kinds, workers);
const queuedRun = async (store: FactoryStore, id: string) => (await store.listRuns(id as Run["work_item_id"]))[0]!;

/** Five implement runs of five items, claimed by workers 0..4 in that order, one ms apart, under a cap of five. */
async function fiveRunning(store: FactoryStore, clock: FakeClock) {
  const items = [];
  for (let i = 0; i < 5; i++) {
    items.push((await store.createWorkItem(issue(i + 1), system, { enqueue: { kind: "implement", idempotency_key: `k${i}` } })).item);
  }
  const runs = [];
  for (let i = 0; i < 5; i++) {
    clock.advance(1);
    await request(store as SqlFactoryStore, clock, await queuedRun(store, items[i]!.id));
    runs.push((await claimAs(store, clock, i, ["implement"], 5))!);
  }
  return runs;
}

describe.each(BACKENDS)("FactoryStore contract, pause: $name", ({ make }) => {
  it("pause <n> pauses the n workers whose runs started most recently, and only those", async () => {
    const { store, clock } = await make();
    await fiveRunning(store, clock);
    const r = await store.pauseWorkers({ count: 2 }, BY);
    expect(r.paused).toEqual([wid(4), wid(3)]);
    expect(await store.workerPause(wid(4))).toMatchObject({ worker_id: wid(4), paused_by: BY });
    expect(await store.workerPause(wid(3))).toMatchObject({ worker_id: wid(3), paused_by: BY });
    for (const i of [0, 1, 2]) expect(await store.workerPause(wid(i))).toBeNull();
    // A second pause takes the next ones, never one already paused.
    expect((await store.pauseWorkers({ count: 1 }, BY)).paused).toEqual([wid(2)]);
  });

  it("a paused worker's claim returns no run; the others still claim", async () => {
    const { store, clock } = await make();
    const { item: t } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    const { item: i } = await store.createWorkItem(issue(2), system, { enqueue: { kind: "implement", idempotency_key: "i1" } });
    const busy = (await claimRequested(store, clock, await queuedRun(store, t.id), wid(0)))!;
    expect(busy.lease?.owner).toBe(wid(0));
    expect((await store.pauseWorkers({ count: 1 }, BY)).paused).toEqual([wid(0)]);
    await request(store as SqlFactoryStore, clock, await queuedRun(store, i.id));
    expect(await claimAs(store, clock, 0, ["implement"])).toBeNull();
    expect(await claimAs(store, clock, 1, ["implement"])).not.toBeNull();
  });

  it("pause --all stops every claim, idle loops included, until resume clears every pause", async () => {
    const { store, clock } = await make();
    const { item } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    await request(store as SqlFactoryStore, clock, await queuedRun(store, item.id));
    expect((await store.pauseWorkers({ all: true }, BY)).paused).toEqual(["*"]);
    expect(await store.workerPause(wid(7))).toMatchObject({ worker_id: "*", paused_by: BY });
    for (const i of [0, 1, 7]) expect(await claimAs(store, clock, i, ["triage"])).toBeNull();
    expect((await store.listWorkerPauses()).map((p) => p.worker_id)).toEqual(["*"]);
    expect(await store.resumeWorkers()).toEqual({ cleared: 1 });
    expect(await store.listWorkerPauses()).toEqual([]);
    expect(await claimAs(store, clock, 7, ["triage"])).not.toBeNull();
  });

  it("pauseRun puts the run back in queued with paused_at, keeping attempt; the resuming claim adds nothing to it", async () => {
    const { store, clock } = await make();
    const { item } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "implement", idempotency_key: "i" } });
    const run = (await claimRequested(store, clock, await queuedRun(store, item.id), wid(0)))!;
    expect(run.attempt).toBe(1);
    clock.advance(5);
    const r = await store.pauseRun(run.id, run.lease!.token, { paused_by: BY, session_id: "sess-1", resume: RESUME });
    expect(r.ok).toBe(true);
    const paused = (await store.getRun(run.id))!;
    expect(paused).toMatchObject({
      status: "queued", attempt: 1, lease: null, outcome: null, acknowledged_at: null, finished_at: null,
      paused_at: clock.now().toISOString(), paused_by: BY, session_id: "sess-1", resume: RESUME,
    });
    // Not finished: nothing for the controller to acknowledge, and the item is untouched.
    expect(await store.listUnacknowledgedRuns(10)).toEqual([]);
    expect((await store.getWorkItem(item.id))!.version).toBe(item.version);
    // The old token is fenced off.
    expect(await store.heartbeat(run.id, run.lease!.token, LEASE)).toEqual({ ok: false, reason: "lease_lost" });
    expect(await store.pauseRun(run.id, run.lease!.token, { paused_by: BY, session_id: null, resume: RESUME })).toEqual({ ok: false, reason: "lease_lost" });

    const again = (await claimRequested(store, clock, paused, wid(1)))!;
    expect(again).toMatchObject({ id: run.id, status: "running", attempt: 1, paused_at: null, paused_by: null, session_id: "sess-1", resume: RESUME });
    expect(again.lease!.token).toBe(run.lease!.token + 1);
    // A later ordinary reclaim (after the reaper) counts again.
    clock.advance(LEASE + 1);
    await store.expireLeases(3);
    expect((await claimRequested(store, clock, (await store.getRun(run.id))!, wid(1)))!.attempt).toBe(2);
  });

  it("new run columns are null on runs that were never paused", async () => {
    const { store } = await make();
    const { item } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t" } });
    expect((await store.listRuns(item.id))[0]).toMatchObject({ paused_at: null, paused_by: null, session_id: null, resume: null });
  });
});

describe("pause survives a store reopen (SQLite file)", () => {
  it("paused workers stay paused and the paused run stays paused until workers resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-pause-"));
    try {
      const file = join(dir, "factory.db");
      const clock = new FakeClock();
      const open = async () => {
        const s = new SqlFactoryStore(new SqliteDriver(file), clock);
        await s.migrate();
        return s;
      };
      let store = await open();
      const { item } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "implement", idempotency_key: "i" } });
      const run = (await claimRequested(store, clock, await queuedRun(store, item.id), wid(0)))!;
      await store.pauseWorkers({ count: 1 }, BY);
      await store.pauseWorkers({ all: true }, BY);
      await store.pauseRun(run.id, run.lease!.token, { paused_by: BY, session_id: "s", resume: RESUME });
      await store.close();

      store = await open();
      expect((await store.listWorkerPauses()).map((p) => p.worker_id).sort()).toEqual(["*", wid(0)].sort());
      expect((await store.listRuns(item.id))[0]).toMatchObject({ status: "queued", paused_by: BY });
      await request(store, clock, await queuedRun(store, item.id));
      expect(await claimAs(store, clock, 0, ["implement"])).toBeNull();
      expect(await claimAs(store, clock, 1, ["implement"])).toBeNull();
      await store.resumeWorkers();
      await store.close();

      store = await open();
      expect(await claimAs(store, clock, 0, ["implement"])).toMatchObject({ id: run.id, attempt: 1 });
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
