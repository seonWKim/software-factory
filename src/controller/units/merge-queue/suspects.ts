import type { UnitOperations } from "../../router/unit.js";
import { canReadLocal } from "../../../shared/local-merge-sandbox.js";
import { BATCH_CAP } from "../../actors/merge-queue/merge-queue.batch.js";
import type { MergeQueueEntry } from "../../actors/merge-queue/merge-queue.store.js";
import type { Ctx } from "../context.js";

type WorkItem = NonNullable<Awaited<ReturnType<UnitOperations["local-merge"]["item"]>>>;

/** The head of the item's local branch now; null when this controller's sandbox cannot read it. */
export async function headOf(c: Ctx, item: WorkItem): Promise<string | null> {
  const sandbox = c.k.d.sandbox;
  return canReadLocal(sandbox) ? sandbox.localBranch({ repo: c.k.cfg.repo.path, branch: c.unit("local-merge").branchOf(item) }) : null;
}

/**
 * The entries the next batch takes (design 10-event-driven, 2026-12-12): the first `BATCH_CAP`, ending before the
 * first suspect, so the queue's order holds and a suspect is checked alone once it is the head. A suspect is an entry
 * whose batch came back red while its branch was at the head it still has (or that cannot be read now).
 */
export async function batchMembers(c: Ctx, live: readonly MergeQueueEntry[], items: ReadonlyMap<string, WorkItem>): Promise<MergeQueueEntry[]> {
  const members: MergeQueueEntry[] = [];
  for (const e of live.slice(0, BATCH_CAP)) {
    if (e.suspect_head !== null) {
      const item = items.get(e.entry_id);
      const head = item ? await headOf(c, item) : null;
      if (head === null || head === e.suspect_head) break;
    }
    members.push(e);
  }
  return members;
}
