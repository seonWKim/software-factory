// Standing approvals' words (design 05-standing-approvals): the rule IDs, the actor and the spec decision detail.

import type { Actor, GateOutcome, SpecKind, StandingGate, StateChangeDetail, Tier, WorkItem } from "./types.js";

export const SPEC_GATE: StandingGate = "spec";

/** A phase of a split, a spec that proposes phases, or a single spec. */
export function specKind(it: Pick<WorkItem, "parent_id">, proposesPhases: boolean): SpecKind {
  if (it.parent_id !== null) return "phase";
  return proposesPhases ? "split" : "single";
}

/** The detail fields of a spec decision. IDs and codes only: `owner_id` is a user ID, never a display name. */
export function specDecisionDetail(input: {
  tier: Tier | null;
  kind: SpecKind;
  outcome: GateOutcome;
  spec_changed: boolean;
  actor: Actor;
}): StateChangeDetail {
  return {
    gate: SPEC_GATE,
    tier: input.tier,
    kind: input.kind,
    outcome: input.outcome,
    spec_changed: input.spec_changed,
    owner_id: input.actor.kind === "user" ? input.actor.id : null,
  };
}

/** The state-change reason of a spec a rule approved. Not a human decision, so the run check does not read it. */
export const STANDING_APPROVED = "standing_approved";

/** The rule ID a person types: `<gate>-t<tier>`, e.g. `spec-t1`. */
export function ruleId(gate: StandingGate, tier: Tier): string {
  return `${gate}-t${tier}`;
}

/** The actor of an approval by a rule: `standing:<rule-id>`. The owner who turned it on is in the detail. */
export function standingActor(gate: StandingGate, tier: Tier): Actor {
  return { kind: "system", id: `standing:${ruleId(gate, tier)}` };
}
