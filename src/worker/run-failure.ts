// A failed agent step's detail (the worker's runner): the runner's error, and for a gate Stop check that ran out its
// limit, how long recent merge-check runs took.

import type { FactoryStore } from "../interfaces/factory-store.js";
import { type AgentRunResult, MERGE_CHECK_LOOKBACK_MS, MERGE_CHECK_TIMES, STOP_CHECK_TIMED_OUT } from "../shared/agent-runner.js";
import type { Run } from "../shared/types.js";

/**
 * A failed step's detail: the runner's error. A `stop_check_timed_out` one also says how long the merge-check runs
 * that finished in the last MERGE_CHECK_LOOKBACK_MS took (newest first, from the store's finished runs), since those
 * run the whole check list: the measure to set `agent_stop_check_ms` by.
 */
export async function runFailureDetail(result: Pick<AgentRunResult, "error">, store: Pick<FactoryStore, "listRunsFinishedWithin">): Promise<string> {
  const error = result.error ?? "";
  if (!error.startsWith(`${STOP_CHECK_TIMED_OUT}: `)) return error;
  const took = (await store.listRunsFinishedWithin(MERGE_CHECK_LOOKBACK_MS)).filter((r) => r.kind === "merge-check" && r.status === "succeeded").map(runMinutes)
    .filter((m): m is number => m !== null).slice(0, MERGE_CHECK_TIMES);
  return took.length === 0
    ? `${error}; no merge-check run finished in the last ${MERGE_CHECK_LOOKBACK_MS / 3_600_000} hours`
    : `${error}; recent merge-check runs took ${took.map((m) => `${m} min`).join(", ")} (newest first)`;
}

/** A finished run's length in whole minutes, rounded up; null without both times. */
function runMinutes(r: Pick<Run, "started_at" | "finished_at">): number | null {
  if (!r.started_at || !r.finished_at) return null;
  return Math.ceil((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60_000);
}
