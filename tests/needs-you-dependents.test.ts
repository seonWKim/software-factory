// Stuck blockers in Needs you (design 09-status-page, 2026-12-05): an item's dependents are the open items with a
// stored dependency edge to its source id, counted once per list read; the list row carries the count, and a blocker
// an agent asked about shows in Needs you with "N items wait on this" and "Blocks another item", counted in needs_you
// even while review_time holds the other asks.

import { describe, expect, it } from "vitest";
import type { WorkItem, WorkItemPatch } from "../src/shared/types.js";
import { NO_FILTERS } from "../src/ui/filters.js";
import { listRows } from "../src/ui/list.js";
import { needsYouCount } from "../src/ui/needs-you.js";
import { askReason, badgesOf } from "../src/ui/priority.js";
import { Withholder } from "../src/ui/withhold.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";

const LEASE = 60_000;

async function harness() {
  const { store, clock } = await newStore();
  const item = async (n: number, patch?: WorkItemPatch) => {
    let it = (await store.createWorkItem(issue(n), system)).item;
    if (patch) {
      const r = await store.transition({ id: it.id, expected_version: it.version, patch, actor: system, reason: "test" });
      if (!r.ok) throw new Error("transition refused");
      it = r.item;
    }
    clock.advance(1_000);
    return it;
  };
  const dependsOn = (dependent: WorkItem, blocker: WorkItem) => store.replaceDependencyEdges(dependent.id, [{ depends_on: blocker.source.id, kind: "depends_on" }]);
  const rows = async () => listRows({ store, w: new Withholder(cleanScanner), now: new Date(clock.now()), lease_ms: LEASE }, NO_FILTERS);
  return { store, item, dependsOn, rows };
}

const ASK: WorkItemPatch = { stage: "RUNNING", blocked_on: "human", blocked_reason: "agent_needs_human" };

describe("dependents from stored edges", () => {
  it("an item's dependents count is the number of open items with an edge to it, and the list row carries it", async () => {
    const h = await harness();
    const blocker = await h.item(1);
    const plain = await h.item(2);
    const a = await h.item(3);
    const b = await h.item(4);
    const closed = await h.item(5);
    for (const d of [a, b, closed]) await h.dependsOn(d, blocker);
    await h.item(6); // an item with no edge either way
    const r = await h.store.transition({ id: closed.id, expected_version: (await h.store.getWorkItem(closed.id))!.version, patch: { stage: "CLOSED", close_reason: "rejected" }, actor: system, reason: "test" });
    expect(r.ok).toBe(true);
    const rows = await h.rows();
    const row = (id: string) => rows.find((x) => x.item.id === id)!;
    expect(row(blocker.id).dependents).toBe(2);
    expect(row(blocker.id).input.dependents).toBe(2);
    expect(row(plain.id).dependents).toBe(0);
    expect(row(a.id).dependents).toBe(0);
  });
});

describe("a blocker an agent asked about in Needs you", () => {
  it("shows in Needs you with 'N items wait on this' and 'Blocks another item'", async () => {
    const h = await harness();
    const blocker = await h.item(1, ASK);
    for (const n of [2, 3]) await h.dependsOn(await h.item(n), blocker);
    const row = (await h.rows()).find((x) => x.item.id === blocker.id)!;
    expect(row.level).toBe("needs_you");
    expect(badgesOf(row.input, row.level, new Date(), LEASE)).toContain("2 items wait on this");
    expect(askReason(row.input, row.level, "09:00", true)).toEqual({ rank_reason: "Blocks another item", held: false });
  });

  it("needsYouCount counts that blocker while review_time holds asks, and not an ask nobody waits on", async () => {
    const h = await harness();
    const blocker = await h.item(1, ASK);
    await h.item(2, ASK); // an ask nobody waits on: held
    await h.dependsOn(await h.item(3), blocker);
    expect(await needsYouCount(h.store, [], true)).toBe(1);
    expect(await needsYouCount(h.store, ["check"], true)).toBe(2);
    expect(await needsYouCount(h.store, [], false)).toBe(2);
  });

  it("a closed dependent does not make an ask urgent", async () => {
    const h = await harness();
    const blocker = await h.item(1, ASK);
    const dep = await h.item(2, { stage: "CLOSED", close_reason: "rejected" });
    await h.dependsOn(dep, blocker);
    expect(await needsYouCount(h.store, [], true)).toBe(0);
  });
});
