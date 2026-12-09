// Blockers first (design 05-coordination, 2026-12-05): after Run next, the claim order (the run scheduler's plan) takes queued runs of items that other
// open items depend on (a stored dependency edge to the item's source id) before the rest; the kind rank still orders
// runs among items with the same dependents status, and a closed dependent counts for nothing.

import { describe, expect, it } from "vitest";
import type { RunKind, WorkItem } from "../src/shared/types.js";
import { issue, newStore, system } from "./helpers/store.js";

async function harness() {
  const { store, clock } = await newStore();
  const item = async (n: number, kind: RunKind | null) => {
    const r = await store.createWorkItem(issue(n), system, kind ? { enqueue: { kind, idempotency_key: `${n}:${kind}` } } : undefined);
    clock.advance(1_000);
    return r.item;
  };
  /** `dependent` waits on `blocker`: the edge stored to the blocker's source id, as the coordination pass writes it. */
  const dependsOn = (dependent: WorkItem, blocker: WorkItem) => store.replaceDependencyEdges(dependent.id, [{ depends_on: blocker.source.id, kind: "depends_on" }]);
  const order = async () => (await store.listQueuedInClaimOrder(10)).map((r) => r.work_item_id);
  return { store, item, dependsOn, order };
}

describe("claim order: blockers first", () => {
  it("a queued run of an item other open items depend on is requested before an older queued run with no dependents", async () => {
    const h = await harness();
    const older = await h.item(1, "triage");
    const blocker = await h.item(2, "triage");
    const dependent = await h.item(3, null);
    expect(await h.order()).toEqual([older.id, blocker.id]);
    await h.dependsOn(dependent, blocker);
    expect(await h.order()).toEqual([blocker.id, older.id]);
    // The run scheduler's plan requests in that order, so the bus hands the blocker's run out first.
    const plan = await h.store.planRunRequests({ workers: 4 });
    expect(plan.request.map((r) => r.run.work_item_id)).toEqual([blocker.id, older.id]);
  });

  it("a dependent that is closed counts for nothing: arrival order again", async () => {
    const h = await harness();
    const older = await h.item(1, "triage");
    const blocker = await h.item(2, "triage");
    const dependent = await h.item(3, null);
    await h.dependsOn(dependent, blocker);
    const r = await h.store.transition({ id: dependent.id, expected_version: dependent.version, patch: { stage: "CLOSED", close_reason: "rejected" }, actor: system, reason: "test" });
    expect(r.ok).toBe(true);
    expect(await h.order()).toEqual([older.id, blocker.id]);
  });

  it("Run next still orders first, before a blocker", async () => {
    const h = await harness();
    const blocker = await h.item(1, "triage");
    const other = await h.item(2, "triage");
    await h.dependsOn(await h.item(3, null), blocker);
    expect(await h.order()).toEqual([blocker.id, other.id]);
    await h.store.runNext(other.id);
    expect(await h.order()).toEqual([other.id, blocker.id]);
  });

  it("the kind rank orders runs among items with the same dependents status", async () => {
    const h = await harness();
    const plainTriage = await h.item(1, "triage");
    const blockerImplement = await h.item(2, "implement");
    const plainReview = await h.item(3, "review");
    const blockerReview = await h.item(4, "review");
    await h.dependsOn(await h.item(5, null), blockerImplement);
    await h.dependsOn(await h.item(6, null), blockerReview);
    const order = await h.order();
    // Blockers first, review before implement among them; then the rest, review before triage.
    expect(order).toEqual([blockerReview.id, blockerImplement.id, plainReview.id, plainTriage.id]);
  });
});
