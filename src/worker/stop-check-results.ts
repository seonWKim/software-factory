// The gate Stop check's stored results (design 04-pre-push-gates), bound to one run: per work item, head commit and
// check list in the store, so a resume or fix step on an unchanged head, on any worker, reuses a finished check.

import type { StopCheckResult, StopCheckResultStore, StopCheckResults } from "../shared/agent-runner.js";
import type { Run, RunId, WorkItemId } from "../shared/types.js";

/** Plain fields and prototype methods, so two bindings of one run are equal (a repair turn gets the same gate hooks). */
class BoundStopCheckResults implements StopCheckResults {
  constructor(private readonly store: StopCheckResultStore, private readonly work_item_id: WorkItemId, private readonly run_id: RunId) {}
  get(head_sha: string, checks: string): Promise<StopCheckResult | null> {
    return this.store.getStopCheckResult({ work_item_id: this.work_item_id, head_sha, checks });
  }
  put(head_sha: string, checks: string, result: StopCheckResult): Promise<boolean> {
    return this.store.recordStopCheckResult({ work_item_id: this.work_item_id, head_sha, checks, run_id: this.run_id, result });
  }
}

export function stopCheckResults(store: StopCheckResultStore, run: Pick<Run, "id" | "work_item_id">): StopCheckResults {
  return new BoundStopCheckResults(store, run.work_item_id, run.id);
}
