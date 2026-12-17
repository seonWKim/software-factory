// An item's status label (design 03-status-labels). Pure.

import { phaseOf, type ItemPhase, type PhaseInput } from "./phase.js";
import type { WorkStatus } from "./work-status.js";

/** Each phase's status. A wait on another item (a dependency, a split's phases) or on outbound shows its stage. */
export const STATUS: Record<ItemPhase, WorkStatus> = {
  done: "done",
  closed: "rejected",
  spec_pending: "needs_approval",
  max_revisions: "needs_approval",
  goal_wait: "needs_approval",
  specced: "needs_approval",
  merge_pending: "ready_to_merge",
  triaging: "triaging",
  implementing: "implementing",
  dependency_hold: "implementing",
  phase_hold: "implementing",
  phases_open: "implementing",
  delivering: "implementing",
  reviewing: "in_review",
  delivering_review: "in_review",
  budget_checkpoint: "needs_human",
  floor_tier: "needs_human",
  rule_of_two: "needs_human",
  agent_needs_human: "needs_human",
  repeated_failure: "needs_human",
  recurring_failure: "needs_human",
  dependency_closed: "needs_human",
  dependency_cycle: "needs_human",
  too_large: "needs_human",
  failed_implement: "needs_human",
  failed_review: "needs_human",
  failed_run: "needs_human",
  max_loops: "needs_human",
  merge_conflict: "needs_human",
  departure_unanswered: "needs_human",
  session_released: "needs_human",
  upstream_wait: "needs_human",
  ci_wait: "needs_human",
  budget_wait: "needs_human",
  person_wait: "needs_human",
};

/** The item's status, from its phase (shared/phase.ts). `changes_nothing`: its plan changes no file, so no approval can happen: needs human. */
export function statusOf(it: PhaseInput, changes_nothing = false): WorkStatus {
  if (changes_nothing) return "needs_human";
  return STATUS[phaseOf(it)];
}
