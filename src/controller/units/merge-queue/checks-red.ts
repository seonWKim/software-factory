import { runKey } from "../../../shared/policy.js";
import type { UnitOperations } from "../../router/unit.js";
import type { MergeQueueEntry } from "../../actors/merge-queue/merge-queue.store.js";
import { SYSTEM } from "../support.js";
import type { Ctx } from "../context.js";

type WorkItemId = NonNullable<Awaited<ReturnType<UnitOperations["local-merge"]["item"]>>>["id"];

/** The state change that sends an item whose merged result failed its checks back to implement (a loop start). */
const MERGE_CHECK_FAILED = "merge_check_failed";

/**
 * A red check for failing checks on the merged result: the item goes back to an implement run as a loop
 * (`merge_check_failed`: stage RUNNING, loop_count + 1, the run keyed by the new loop), or at `max_loops` blocks on
 * a human (a base reconcile neither: it only returns to merge_pending); returns the reason its entry leaves with. Both name the failing tests, or with none the command and its exit
 * text; the state change keeps the output tail. The item first, conditional on it still waiting for the merge: a crash after it leaves an entry whose item
 * no longer waits, which the next step removes; a repeat changes nothing.
 */
export async function checksRedReason(c: Ctx, e: MergeQueueEntry, run: { readonly id: string }, d: Record<string, unknown>): Promise<string> {
  const base = c.k.cfg.repo.base_branch;
  const limit = c.k.cfg.max_loops;
  const tests = (Array.isArray(d.failing_tests) ? d.failing_tests : []).map(String);
  const command = String(d.command);
  const how = String(d.how);
  // The tail as the run kept it (egress-scanned there; null when flagged).
  const tail = typeof d.output_tail === "string" ? d.output_tail : null;
  const what = tests.length > 0
    ? `the merged commit failed its checks; failing tests: ${tests.map((t) => `\`${t.replace(/`/g, "'")}\``).join(", ")}`
    : `\`${command}\` ${how} on the merged commit`;
  let next = `fix it on the branch and run the merge again`;
  await c.unit("transitions").decide(e.work_item_id as WorkItemId, (it) => {
    if (!c.unit("commands").merge.waits(it)) return null;
    // A base reconcile has no spec to implement (design 05-sources): it returns to merge_pending, and Needs you asks the owner.
    if (c.unit("local-merge").reconcileOf(it)) {
      next = "the reconcile moved nothing; resolve it by hand";
      return null;
    }
    const loop = it.loop_count + 1;
    const detail = { entry_id: e.entry_id, run_id: run.id, command, how, failing_tests: JSON.stringify(tests), output_tail: tail };
    if (loop >= limit) {
      next = `that makes ${loop} loops (limit \`max_loops\` = ${limit}), so the factory started no implement run; a human needs to decide`;
      return { patch: { blocked_on: "human", blocked_reason: "max_loops" }, actor: SYSTEM, reason: "max_loops", detail };
    }
    next = `the factory sent it back to the implementer (loop ${loop} of ${limit})`;
    return {
      patch: { stage: "RUNNING", blocked_on: "none", blocked_reason: null, loop_count: loop },
      actor: SYSTEM,
      reason: MERGE_CHECK_FAILED,
      detail,
      enqueue: { kind: "implement", idempotency_key: runKey({ ...it, loop_count: loop }, "implement") },
    };
  });
  return `${what}, so \`${base}\` did not move and the change left the merge queue; ${next}`;
}
