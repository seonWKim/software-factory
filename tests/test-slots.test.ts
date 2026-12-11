import { describe, expect, it } from "vitest";
import type { RunId, RunKind } from "../src/shared/types.js";
import { recordTestSlotWait } from "../src/impl/store/sql/test-slots.js";
import setting, { testSlotCap } from "../src/worker/settings/test-slots.setting.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";

// Host test slots (phase 1 of 3 of local-28caa30d): one worker_test_slots row per full test run in progress on the
// host, its holder's run ID and lease expiry. A take runs under the claim lock, deletes expired rows, and inserts one
// only while the live count is below the cap; a release deletes the asking holder's row only.

const run = (n: number) => `run_${n}` as RunId;
const NOW = "2026-12-07T10:00:00.000Z";
const LEASE = 60_000;

async function rows(store: Awaited<ReturnType<typeof newStore>>["store"]): Promise<{ holder: string }[]> {
  return (await store.db.all("SELECT holder FROM worker_test_slots ORDER BY holder")) as { holder: string }[];
}

describe("test slots: take", () => {
  it("inserts one row with the holder and its lease expiry while the live count is below the cap", async () => {
    const { store, clock } = await newStore();
    expect(await store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    const expires = new Date(clock.now().getTime() + LEASE).toISOString();
    expect(await store.db.all("SELECT holder, expires_at FROM worker_test_slots")).toEqual([{ holder: run(1), expires_at: expires }]);
    expect(await store.takeTestSlot({ holder: run(2), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await rows(store)).toEqual([{ holder: run(1) }, { holder: run(2) }]);
  });

  it("on a full host returns false and writes nothing; a take succeeds again after a release frees a slot", async () => {
    const { store } = await newStore();
    expect(await store.takeTestSlot({ holder: run(1), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    const before = await store.db.all("SELECT * FROM worker_test_slots");
    expect(await store.takeTestSlot({ holder: run(2), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(false);
    expect(await store.db.all("SELECT * FROM worker_test_slots")).toEqual(before);
    expect(await store.releaseTestSlot(run(1), NOW)).toBe(true);
    expect(await store.takeTestSlot({ holder: run(2), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await rows(store)).toEqual([{ holder: run(2) }]);
  });

  it("a holder that already holds a live slot takes no second one", async () => {
    const { store } = await newStore();
    expect(await store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await rows(store)).toEqual([{ holder: run(1) }]);
  });

  it("a take by a holder of a live slot extends only that holder's own lease (the heartbeat renewal)", async () => {
    const { store, clock } = await newStore();
    expect(await store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await store.takeTestSlot({ holder: run(2), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    const other = await store.db.all("SELECT expires_at FROM worker_test_slots WHERE holder = ?", [run(2)]);
    clock.advance(LEASE / 2);
    expect(await store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    const renewed = new Date(clock.now().getTime() + LEASE).toISOString();
    expect(await store.db.all("SELECT expires_at FROM worker_test_slots WHERE holder = ?", [run(1)])).toEqual([{ expires_at: renewed }]);
    expect(await store.db.all("SELECT expires_at FROM worker_test_slots WHERE holder = ?", [run(2)])).toEqual(other);
    // Past the first lease, the renewed slot still counts against the cap; the other one has expired.
    clock.advance(LEASE / 2);
    expect(await store.takeTestSlot({ holder: run(3), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(false);
    expect(await rows(store)).toEqual([{ holder: run(1) }]);
  });

  it("runs under the claim lock: with no claim lock row to read, the take fails and writes nothing", async () => {
    const { store } = await newStore();
    await store.db.run("ALTER TABLE worker_claim_locks RENAME TO moved_claim_locks");
    await expect(store.takeTestSlot({ holder: run(1), cap: 2, lease_ms: LEASE, merge_check: false })).rejects.toThrow(/worker_claim_locks/);
    expect(await rows(store)).toEqual([]);
  });

  it("deletes a slot whose lease has passed, so it no longer counts against the cap", async () => {
    const { store, clock } = await newStore();
    expect(await store.takeTestSlot({ holder: run(1), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    clock.advance(LEASE - 1);
    expect(await store.takeTestSlot({ holder: run(2), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(false);
    clock.advance(1);
    expect(await store.takeTestSlot({ holder: run(2), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await rows(store)).toEqual([{ holder: run(2) }]);
  });
});

describe("test slots: release", () => {
  it("deletes only the asking holder's slot; any other holder's release returns false and changes nothing", async () => {
    const { store } = await newStore();
    await store.takeTestSlot({ holder: run(1), cap: 3, lease_ms: LEASE, merge_check: false });
    await store.takeTestSlot({ holder: run(2), cap: 3, lease_ms: LEASE, merge_check: false });
    const before = await store.db.all("SELECT * FROM worker_test_slots ORDER BY holder");
    expect(await store.releaseTestSlot(run(3), NOW)).toBe(false);
    expect(await store.db.all("SELECT * FROM worker_test_slots ORDER BY holder")).toEqual(before);
    expect(await store.releaseTestSlot(run(1), NOW)).toBe(true);
    expect(await rows(store)).toEqual([{ holder: run(2) }]);
    expect(await store.releaseTestSlot(run(1), NOW)).toBe(false);
  });
});

describe("test_slots setting", () => {
  it("absent, the cap is max(1, floor(cpus / 4)) for the cpus passed in; a set value is used as given", () => {
    expect(testSlotCap(null, 16)).toBe(4);
    expect(testSlotCap(null, 10)).toBe(2);
    expect(testSlotCap(null, 4)).toBe(1);
    expect(testSlotCap(null, 3)).toBe(1);
    expect(testSlotCap(null, 1)).toBe(1);
    expect(testSlotCap(undefined, 8)).toBe(2);
    expect(testSlotCap(7, 16)).toBe(7);
    expect(testSlotCap(1, 64)).toBe(1);
  });
});

// Stored slot waits (design 04-pre-push-tests): a merge-check's refused take writes its waiting row, a grant or a
// release that ends a wait stores one worker_test_slot_waits row.
async function waitFixture() {
  const { store, clock } = await newStore();
  let n = 0;
  const start = async (kind: RunKind): Promise<RunId> => {
    const { item } = await store.createWorkItem(issue(++n), system);
    const { run } = await store.enqueueRun({ work_item_id: item.id, kind, idempotency_key: `k${n}` });
    expect((await claimRequested(store, clock, run, "w", [kind], 1e9))?.id).toBe(run.id);
    return run.id;
  };
  const take = (holder: RunId, merge_check: boolean, cap = 1) => store.takeTestSlot({ holder, cap, lease_ms: LEASE, merge_check });
  const waitRows = () => store.db.all("SELECT run_id, kind, waited_ms, ended_at FROM worker_test_slot_waits ORDER BY seq");
  return { store, clock, start, take, waitRows };
}

describe("test slots: stored waits", () => {
  it("a merge-check's refused take writes its waiting row; a non-merge-check's refused take writes nothing", async () => {
    const { store, start, take } = await waitFixture();
    const holder = await start("implement");
    const impl = await start("implement");
    const mc = await start("merge-check");
    expect(await take(holder, false)).toBe(true);
    expect(await take(impl, false)).toBe(false);
    expect(await rows(store)).toEqual([{ holder }]);
    expect(await take(mc, true)).toBe(false);
    expect(await rows(store)).toEqual([{ holder }, { holder: `waiting:${mc}` }]);
  });

  it("refuses a non-merge-check with a free slot while a merge-check waits, and a holder still renews", async () => {
    const { store, clock, start, take } = await waitFixture();
    const holder = await start("implement");
    const impl = await start("implement");
    const mc = await start("merge-check");
    expect(await take(holder, false, 2)).toBe(true);
    expect(await take(mc, true, 1)).toBe(false); // cap 1 for the merge-check's view: full
    const before = await store.db.all("SELECT * FROM worker_test_slots ORDER BY holder");
    expect(await take(impl, false, 2)).toBe(false);
    expect(await store.db.all("SELECT * FROM worker_test_slots ORDER BY holder")).toEqual(before);
    clock.advance(1000);
    expect(await take(holder, false, 2)).toBe(true);
    const [row] = await store.db.all("SELECT expires_at FROM worker_test_slots WHERE holder = ?", [holder]);
    expect(row?.expires_at).toBe(new Date(clock.now().getTime() + LEASE).toISOString());
  });

  it("keeps waiting_since across re-records and stores one wait row at the grant", async () => {
    const { store, clock, start, take, waitRows } = await waitFixture();
    const holder = await start("implement");
    const mc = await start("merge-check");
    await take(holder, false);
    expect(await take(mc, true)).toBe(false);
    const since = new Date(clock.now().getTime()).toISOString();
    clock.advance(5000);
    await recordTestSlotWait(store, clock.now(), { holder: mc, lease_ms: LEASE });
    expect(await take(mc, true)).toBe(false);
    expect(await store.db.all("SELECT waiting_since FROM worker_test_slots WHERE holder = ?", [`waiting:${mc}`])).toEqual([{ waiting_since: since }]);
    clock.advance(5000);
    await store.releaseTestSlot(holder, clock.now().toISOString());
    expect(await take(mc, true)).toBe(true);
    expect(await waitRows()).toEqual([{ run_id: mc, kind: "merge-check", waited_ms: 10_000, ended_at: clock.now().toISOString() }]);
    expect(await rows(store)).toEqual([{ holder: mc }]);
    expect(await take(mc, true)).toBe(true); // a renewal ends no wait
    expect((await waitRows()).length).toBe(1);
  });

  it("a release ends the wait once; a take granted at its first try writes none; an expired waiter writes none", async () => {
    const { store, clock, start, take, waitRows } = await waitFixture();
    const holder = await start("implement");
    const mc = await start("merge-check");
    const gone = await start("merge-check");
    expect(await take(holder, false)).toBe(true);
    expect(await waitRows()).toEqual([]);
    expect(await take(mc, true)).toBe(false);
    expect(await take(gone, true)).toBe(false);
    clock.advance(2000);
    await store.releaseTestSlot(mc, clock.now().toISOString()); // the wait's abort
    expect(await waitRows()).toEqual([expect.objectContaining({ run_id: mc, waited_ms: 2000 })]);
    await store.releaseTestSlot(mc, clock.now().toISOString());
    expect((await waitRows()).length).toBe(1);
    clock.advance(LEASE + 1);
    await store.releaseTestSlot(holder, clock.now().toISOString());
    expect(await take(holder, false)).toBe(true); // deletes the expired waiting row of `gone`
    expect((await waitRows()).length).toBe(1);
    expect(await rows(store)).toEqual([{ holder }]);
  });

  it("lists the wait history newest first, at most the limit", async () => {
    const { store, clock, start, take } = await waitFixture();
    const holder = await start("implement");
    const a = await start("merge-check");
    const b = await start("merge-check");
    await take(holder, false);
    for (const id of [a, b]) {
      await take(id, true);
      clock.advance(1000);
      await store.releaseTestSlot(id, clock.now().toISOString());
    }
    expect((await store.listTestSlotWaitHistory(10)).map((w) => w.run_id)).toEqual([b, a]);
    expect((await store.listTestSlotWaitHistory(1)).map((w) => w.run_id)).toEqual([b]);
  });
});
