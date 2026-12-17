// The words of `factory status <id>`'s trail: each state change's stage and reason.

const TRAIL_STAGE_WORDS: Record<string, string> = { NEW: "New", READY: "Queued", RUNNING: "Running", REVIEW: "In review", CLOSED: "Closed" };

/** The stage column of a trail line: `New` with no previous stage, `From → To` when it moved, `(no change)` when it did not. */
export function stageWords(stage: { from: unknown; to: unknown } | undefined): string {
  if (!stage) return "(no change)";
  const word = (s: unknown): string => TRAIL_STAGE_WORDS[String(s)] ?? String(s);
  return stage.from == null ? word(stage.to) : `${word(stage.from)} → ${word(stage.to)}`;
}

// The dashboard's sentence for each state change's reason code (web/src/i18n/en/work-history.ts, `timeline.<code>`), the
// CLI's copy of it. `{who}` starts a sentence and `{whom}` ends one: both name the change's actor.
export const TIMELINE_WORDS: Record<string, string> = {
  intake: "Created by {whom}",
  triaged: "{who} wrote the plan",
  triaged_auto_approved: "The plan was approved automatically",
  triaged_phase_approved: "This phase's plan was approved automatically",
  phase_spec_auto_approved: "This phase's plan was approved automatically",
  spec_approved: "{who} approved the plan",
  spec_rejected: "{who} rejected the plan",
  spec_revision_requested: "{who} asked for a new plan",
  departures_approved: "Change of plan approved",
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
  brain_folder_readonly: "Closed: the plan only touches a read-only context folder, so the owner has to take it from here",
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
  lease_expired: "The step stopped responding, so the factory took it back and will try again",
  revise_queued: "Feedback queued for the next run",
  human_verdict: "{who} recorded a verdict",
};

/** A state change's reason in the dashboard's words: its sentence with the actor as "you" for a person, else "the factory" (one owner); "Changed" for a code with no sentence. */
export function changeReasonWords(code: string, actor: { kind: string }): string {
  const whom = actor.kind === "user" ? "you" : "the factory";
  const who = whom.charAt(0).toUpperCase() + whom.slice(1);
  return (TIMELINE_WORDS[code] ?? "Changed").replace("{who}", who).replace("{whom}", whom);
}
