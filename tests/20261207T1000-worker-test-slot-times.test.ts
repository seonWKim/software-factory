import { describe, expect, it } from "vitest";
import type { RunId, RunKind } from "../src/shared/types.js";
import { recordTestSlotWait } from "../src/impl/store/sql/test-slots.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";

// Test slot priority and times (design 04-pre-push-gates): a take by a run that is not a merge-check is refused while
// a live merge-check waiting row exists; the attempt keeps the first grant and the last release.

const LEASE = 60_000;

async function fixture() {
  const { store, clock } = await newStore();
  let n = 0;
  const start = async (kind: RunKind): Promise<RunId> => {
    const { item } = await store.createWorkItem(issue(++n), system);
    const { run } = await store.enqueueRun({ work_item_id: item.id, kind, idempotency_key: `k${n}` });
    const claimed = await claimRequested(store, clock, run, "w", [kind], 1e9);
    expect(claimed?.id).toBe(run.id);
    return run.id;
  };
  const take = (holder: RunId, merge_check: boolean, cap = 1) => store.takeTestSlot({ holder, cap, lease_ms: LEASE, merge_check });
  return { store, clock, start, take };
}

describe("merge-check first for test slots", () => {
  it("gives the freed slot to the waiting merge-check, not to an implement run that polls first", async () => {
    const { store, clock, start, take } = await fixture();
    const holder = await start("implement");
    const impl = await start("implement");
    const mc = await start("merge-check");
    expect(await take(holder, false)).toBe(true);
    expect(await take(impl, false)).toBe(false);
    await recordTestSlotWait(store, clock.now(), { holder: impl, lease_ms: LEASE });
    expect(await take(mc, true)).toBe(false);
    await recordTestSlotWait(store, clock.now(), { holder: mc, lease_ms: LEASE });
    await store.releaseTestSlot(holder, clock.now().toISOString());
    expect(await take(impl, false)).toBe(false);
    expect(await take(mc, true)).toBe(true);
  });

  it("refuses a new grant to a non-merge-check while a merge-check waits, but renews a slot it holds", async () => {
    const { store, clock, start, take } = await fixture();
    const holder = await start("implement");
    const other = await start("implement");
    const mc = await start("merge-check");
    expect(await take(holder, false, 2)).toBe(true);
    await recordTestSlotWait(store, clock.now(), { holder: mc, lease_ms: LEASE });
    expect(await take(other, false, 2)).toBe(false); // a slot is free, but the merge-check waits
    expect(await take(holder, false, 2)).toBe(true); // renewal
    expect(await take(mc, true, 2)).toBe(true);
    expect(await take(other, false, 2)).toBe(false); // full again
  });

  it("lets other runs take once the merge-check's waiting row has expired", async () => {
    const { store, clock, start, take } = await fixture();
    const other = await start("implement");
    const mc = await start("merge-check");
    await recordTestSlotWait(store, clock.now(), { holder: mc, lease_ms: 1000 });
    expect(await take(other, false)).toBe(false);
    clock.advance(2000);
    expect(await take(other, false)).toBe(true);
  });
});

describe("slot times on the run attempt", () => {
  it("writes the first grant and the last release, and leaves an attempt with no slot null", async () => {
    const { store, clock, start, take } = await fixture();
    const id = await start("implement");
    const none = await start("implement");
    expect(await store.listRunSlotTimes([id, none])).toEqual({ [id]: { slot_granted_at: null, slot_released_at: null }, [none]: { slot_granted_at: null, slot_released_at: null } });
    const first = clock.now().toISOString();
    expect(await take(id, false)).toBe(true);
    clock.advance(1000);
    expect(await take(id, false)).toBe(true); // renewal keeps the grant time
    const released1 = clock.now().toISOString();
    await store.releaseTestSlot(id, released1);
    clock.advance(1000);
    expect(await take(id, false)).toBe(true); // a regrant keeps the first grant time
    const released2 = clock.now().toISOString();
    await store.releaseTestSlot(id, released2);
    const times = await store.listRunSlotTimes([id, none]);
    expect(times[id]).toEqual({ slot_granted_at: first, slot_released_at: released2 });
    expect(times[none]).toEqual({ slot_granted_at: null, slot_released_at: null });
  });
});
