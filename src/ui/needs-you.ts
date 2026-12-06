// The Needs-you list (design 09-status-page): one row per open work item in the state table's Needs-you group
// (NEEDS_YOU, priority.ts: ready to merge, needs approval, needs you), and one row per system action, each open alarm
// its own row (the Tasks page's "Check" group). A triage run's ask (Waiting), a failed run (Problem), a stuck item and
// an item started past a deadlock are no row. The overview's `needs_you` is the number of these rows that are not
// held (priority.ts askReason: before `review_time` only urgent asks count), so the tab title, the sidebar badge, the
// top-bar chip, the Work page's Needs-you group and the Tasks page's section (web/src/views/task-work.tsx) agree.

import { FAILED_PHASES, phaseOf } from "../shared/phase.js";
import { AGENT_NEEDS_HUMAN, blockingRunKind } from "../shared/policy.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { WorkItem } from "../shared/types.js";
import { LIST_LIMIT, dependentCounts } from "./list.js";

/**
 * The number of Needs-you rows not held: while `holding` (priority.ts holdingNow) the waiting merges (phase
 * merge_pending) and every other Needs-you item that blocks another item (open dependents, list.ts dependentCounts:
 * askReason ranks it "Blocks another item", never held); else every open item blocked on the budget, every open item
 * blocked on a person except a failed run's and a triage run's ask (store reads only; the runs only of an item an agent
 * asked from); plus one per system action in `checks`. The dependency edges are read only while holding, and only
 * when such an ask is open.
 */
export async function needsYouCount(
  store: Pick<FactoryStore, "countWorkItemsWhere" | "listWorkItemsWhere" | "listRuns" | "listDependencyEdges">,
  checks: readonly unknown[],
  holding: boolean,
): Promise<number> {
  if (holding) return (await urgentAsks(store)) + checks.length;
  const budget = await store.countWorkItemsWhere({ blocked_on: "budget", exclude_closed: true });
  return budget + (await personAsks(store)).length + checks.length;
}

/** While asks are held: the waiting merges, and every other Needs-you item that other open items depend on. */
async function urgentAsks(store: Parameters<typeof needsYouCount>[0]): Promise<number> {
  const merges = await store.countWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
  const asks = [
    ...(await store.listWorkItemsWhere({ blocked_on: "budget", exclude_closed: true, limit: LIST_LIMIT })),
    ...(await personAsks(store)).filter((it) => phaseOf(it) !== "merge_pending"),
  ];
  if (asks.length === 0) return merges;
  const dependents = await dependentCounts(store, await store.listWorkItemsWhere({ exclude_closed: true, limit: LIST_LIMIT }));
  return merges + asks.filter((it) => (dependents.get(it.source.id) ?? 0) > 0).length;
}

/** The open items blocked on a person, except a failed run's and a triage run's ask (the runs read only of an agent's ask). */
async function personAsks(store: Pick<FactoryStore, "listWorkItemsWhere" | "listRuns">): Promise<WorkItem[]> {
  const out: WorkItem[] = [];
  for (const it of await store.listWorkItemsWhere({ blocked_on: "human", exclude_closed: true, limit: LIST_LIMIT })) {
    if (FAILED_PHASES.has(phaseOf(it))) continue;
    if (it.blocked_reason === AGENT_NEEDS_HUMAN && blockingRunKind(it.blocked_reason, await store.listRuns(it.id)) === "triage") continue;
    out.push(it);
  }
  return out;
}
