// The gate Stop check's stored results (design 04-pre-push-gates), bound to one run: per work item, head commit and
// check list in the store, so a resume or fix step on an unchanged head, on any worker, reuses a finished check.

import type { StopCheckResultStore, StopCheckResults } from "../shared/agent-runner.js";
import type { Run } from "../shared/types.js";

export function stopCheckResults(store: StopCheckResultStore, run: Pick<Run, "id" | "work_item_id">): StopCheckResults {
  const key = (head_sha: string, checks: string) => ({ work_item_id: run.work_item_id, head_sha, checks });
  return {
    get: (head, checks) => store.getStopCheckResult(key(head, checks)),
    put: (head, checks, result) => store.recordStopCheckResult({ ...key(head, checks), run_id: run.id, result }),
  };
}
