// What each store table the worker declares holds, one line each, and what a column means where its name does not
// say (key `table.column`). Read by the Data page (src/ui/data.ts, design 09-dashboard-app); checked by
// tests/data-table-docs.test.ts.

export const TABLE_DOCS: Readonly<Record<string, string>> = {
  worker_claim_locks: "The lock a worker holds while it claims a run, so two never claim the same one.",
  worker_claim_pauses: "Claim pauses in effect (a model stall, a usage limit) and when each ends.",
  worker_host_sleeps: "Times a worker's machine slept, and for how long.",
  worker_inbox: "Bus messages the worker already handled, kept so a message is handled once.",
  worker_outbox: "Messages the worker emitted for the bus, until they are published.",
  worker_pauses: "Workers the owner paused, and when.",
  worker_processes: "Running worker processes and their slots, as each last reported.",
  worker_run_attempts: "Each attempt of a run: the worker, the status, the error and the tokens used.",
  "worker_run_attempts.failure_class": "How a failed attempt failed: whether it is retried, and how.",
  "worker_run_attempts.slot_granted_at": "When the attempt first got a host test slot (UTC); empty when it took none.",
  "worker_run_attempts.slot_released_at": "When the attempt last gave its test slot back (UTC); empty when it took none.",
  worker_run_steps: "The step journal of a run: a finished step is not run again when the run resumes.",
  worker_runs: "Runs of work items (triage, implement, review and others): status, lease and outcome.",
  "worker_runs.kind": "triage, implement, review, update, resolve, manual, interactive, improve or merge-check.",
  "worker_runs.status": "queued, running, succeeded, failed or cancelled.",
  "worker_runs.outcome": "JSON result of the run; usage.cost_usd is its cost in dollars.",
  "worker_runs.finished_at": "When the run ended (UTC); Spend counts a run on this day.",
  "worker_runs.run_next_seq": "Set by the owner's Run next on a queued run: it starts first, the highest number first; empty for every other run.",
  worker_stop_check_results: "Each finished gate Stop check of a work item, per head commit and check list: whether it passed, else the failed check and why.",
};
