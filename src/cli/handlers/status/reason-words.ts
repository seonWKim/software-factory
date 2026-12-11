// The dashboard's sentence for each reason code of an item's wait (ui/why.ts ReasonCode), for `factory status`. The web
// app words a code from its own catalog (web/src/i18n/en/work-why.ts, `why.reason.<code>`); a feature may not import that
// file, so this table is the CLI's copy of it. `{name}` is filled from the row's values (`why.params`).

export const REASON_WORDS: Record<string, string> = {
  closed: "Closed",
  closed_as: "Closed: {reason}",
  budget: "Waiting for a person to answer the budget check",
  merge_pending: "Ready to merge: waiting for a person to merge the PR",
  spec_pending: "Waiting for a person to approve the plan",
  max_revisions: "The plan reached its revision limit: a person approves, revises or rejects it",
  dependency_closed: "{ref} was closed without a merge: a person decides how this item goes on",
  dependency_cycle: "Its dependencies form a cycle ({cycle}): a person removes one link",
  max_loops: "Too many review loops: a person decides what happens next",
  merge_conflict: "A merge conflict needs a person",
  recurring_none: "Held by a recurring failure; its runs hold no failed run to name it. A person retries it (/retry) or rejects it",
  recurring_stalled: "Held by a recurring failure. {failure}. The model stalled, so a plain retry is likely enough: /retry",
  recurring_rate_limited: "Held by a recurring failure. {failure}. A usage or rate limit stopped it, so a plain retry is likely enough: /retry",
  recurring_infra: "Held by a recurring failure. {failure}. The factory's own infrastructure failed, not the task, so a plain retry is likely enough: /retry",
  recurring_own: "Held by a recurring failure. {failure}. It is the task's own failure, so a plain retry will likely fail again: change the plan, the code or the setup first, then /retry",
  failed_triage: "Triage failed. {failure} Decide what happens next",
  failed_implement: "Building failed. {failure} Decide what happens next",
  failed_review: "Review failed. {failure} Decide what happens next",
  failed_update: "Bringing the change up to date failed. {failure} Decide what happens next",
  failed_step: "A step failed. {failure} Decide what happens next",
  repeated_triage: "Triage failed twice the same way. Decide what happens next",
  repeated_implement: "Building failed twice the same way. Decide what happens next",
  repeated_step: "A step failed twice the same way. Decide what happens next",
  agent_needs_human: "The agent asked a question: a person answers it",
  floor_tier: "The change touches a protected area: a person approves it",
  rule_of_two: "Held by the Rule of Two: a person approves the run before it starts",
  session_released: "The terminal session ended without a change: a person retries or rejects it",
  changes_requested: "Review found problems in a change a person opened: its author fixes them",
  empty_diff: "The change has nothing to review against the base: a person decides what happens next",
  delivery_failed: "Delivering the change failed: a person decides what happens next",
  checks_failed: "The change passed review but its checks failed: a person decides what happens next",
  checks_failed_update: "The checks failed and the branch conflicts with the base: it is brought up to date first",
  eval_regression: "The change made the factory's own test cases worse: a person decides what happens next",
  person_idle: "Waiting for a person: the item is {stage}; next, a person retries, resolves or rejects it",
  person_code: "Waiting for a person to decide what happens next",
  person: "Waiting for a person: {reason}",
  deadlock: "Running at the same time as \"{holder}\", which changes some of the same files. If they clash, you'll be asked when it merges.",
  deadlock_unknown: "Running at the same time as another item, which changes some of the same files. If they clash, you'll be asked when it merges.",
  running: "Running {kind}",
  paused_rate_limit: "Paused by a usage or rate limit until {until}",
  paused_model_stall: "Paused: the model is not answering; runs start again once a probe answers",
  paused_model_credential: "Waiting for a model credential",
  paused_forge_auth: "Paused: the forge refused the factory's credentials, until {until}",
  paused_preflight: "Paused: a push or PR access check failed, until {until}",
  dependency: "Waiting for {refs} to merge",
  dependency_unknown: "Waiting for another issue to merge",
  phase_parent_one: "Waiting for its phase {ref} to merge",
  phase_parent_many: "Waiting for its {count} open phases to merge",
  phase_parent: "Waiting for its phases to merge",
  phase_prev_ref: "Waiting for the previous phase {ref} to merge",
  phase_prev: "Waiting for the previous phase to merge",
  ci: "Waiting for CI",
  other_issue: "Waiting on another issue",
  held_running: "Held behind {holder}, which is running",
  held_pr: "Held behind {holder}, which has an open PR",
  held_waiting: "Held behind {holder}, which is queued ahead of it",
  not_before: "Retry waits until {until}",
  queued_at: "Queued at position {position}",
  queued: "Queued {kind}",
  waits_session: "Waits for a session: workers do not take {kind} runs",
  idle: "Nothing moves it: no run is queued",
};

/** The item's stage in words (`why.stage.<stage>` in the web catalog), for the `person_idle` sentence. */
const STAGE_WORDS: Record<string, string> = {
  NEW: "new, not triaged yet", READY: "planned, not started", RUNNING: "being built", REVIEW: "in review", CLOSED: "closed",
};

/** A reason code and its values in the dashboard's words; a value that is not text as the sentence needs it reads as it is, an unknown name as nothing. */
export function reasonWords(code: string, params: Readonly<Record<string, string | number>>): string {
  return (REASON_WORDS[code] ?? "").replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = String(params[name] ?? "");
    return name === "stage" ? (STAGE_WORDS[v] ?? v) : v;
  });
}

const TRAIL_STAGE_WORDS: Record<string, string> = { NEW: "New", READY: "Queued", RUNNING: "Running", REVIEW: "In review", CLOSED: "Closed" };

/** The stage column of a trail line: `New` with no previous stage, `From → To` when it moved, `(no change)` when it did not. */
export function stageWords(stage: { from: unknown; to: unknown } | undefined): string {
  if (!stage) return "(no change)";
  const word = (s: unknown): string => TRAIL_STAGE_WORDS[String(s)] ?? String(s);
  return stage.from == null ? word(stage.to) : `${word(stage.from)} → ${word(stage.to)}`;
}

// The dashboard's sentence for each state change's reason code (web/src/i18n/en/work-history.ts, `timeline.<code>`), the
// CLI's copy as above. `{who}` starts a sentence and `{whom}` ends one: both name the change's actor.
export const TIMELINE_WORDS: Record<string, string> = {
  intake: "Created by {whom}",
  triaged: "{who} wrote the plan",
  triaged_auto_approved: "The plan was approved automatically",
  triaged_phase_approved: "This phase's plan was approved automatically",
  phase_spec_auto_approved: "This phase's plan was approved automatically",
  spec_approved: "{who} approved the plan",
  spec_rejected: "{who} rejected the plan",
  spec_revision_requested: "{who} asked for a new plan",
  changes_requested: "{who} asked for changes",
  retry_requested: "{who} asked for a retry",
  resolve_requested: "{who} asked to fix the conflict",
  interactive_takeover: "{who} took over in a terminal",
  implemented: "Building finished",
  session_finished: "The terminal session finished",
  session_released: "The terminal session was handed back",
  update_started: "Started bringing the change up to date",
  update_pushed: "The change was brought up to date",
  update_conflict: "The change conflicts with the main branch",
  update_tests_failed: "Checks failed after the update",
  auto_resolve_started: "Started fixing a conflict",
  auto_resolve_retry: "Trying again to fix a conflict",
  resolved: "The conflict was fixed",
  resolve_failed: "Fixing the conflict failed",
  push_delivered: "The change was pushed",
  pr_delivered: "The pull request was opened",
  pr_merged: "The change was merged",
  local_merged: "The change was merged",
  pr_closed_unmerged: "The pull request was closed without merging",
  pr_closed_for_source: "The pull request was closed",
  source_closed: "The task was closed where it came from",
  review_passed: "Review passed",
  review_bug: "Review found a problem",
  review_unchanged_head: "Review found nothing new",
  checks_pending: "Waiting for checks",
  checks_failed: "Checks failed",
  main_red: "Checks on the main branch are failing",
  max_loops: "Too many review rounds, so it needs you",
  max_revisions: "Too many plan changes, so it needs you",
  run_failed: "A step failed",
  repeated_failure: "Failed twice the same way, so it needs you",
  recurring_failure: "Held by a recurring failure, so it needs you",
  run_ignored: "A late result was ignored",
  merge_check_queued: "Merge check queued",
  merge_check_done: "Merge check finished",
  merge_check_failed: "Merge check failed",
  dependency_hold: "Waiting for another task",
  dependency_released: "The task it waited for finished",
  budget_rejected: "{who} stopped it at the budget limit",
  budget_continued: "{who} continued past the budget limit",
  coordination_approved: "{who} approved it to go on",
  reverted: "The change was reverted",
  fixed_forward: "A fix was made after the merge",
  fixes_pr_linked: "Linked to the change it fixes",
  floor_blocked: "Held by a safety rule, so it needs you",
  fix_spec_approved: "The fix plan was approved automatically",
  standing_approved: "Approved by a standing rule",
  delivery_failed: "Delivering the change failed",
  empty_diff: "The step changed nothing",
  lease_expired: "The run's lease expired: the worker stopped without a heartbeat",
  revise_queued: "Feedback queued for the next run",
  human_verdict: "{who} recorded a verdict",
};

/** A state change's reason in the dashboard's words: its sentence with the actor as "you" for a person, else "the factory" (one owner); "Changed" for a code with no sentence. */
export function changeReasonWords(code: string, actor: { kind: string }): string {
  const whom = actor.kind === "user" ? "you" : "the factory";
  const who = whom.charAt(0).toUpperCase() + whom.slice(1);
  return (TIMELINE_WORDS[code] ?? "Changed").replace("{who}", who).replace("{whom}", whom);
}
