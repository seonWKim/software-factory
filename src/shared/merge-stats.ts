// Drop-back and tier-rule figures from merge outcomes (design 06-stats). Pure.

import type { MergeEvaluation } from "./stores/merge-evaluation.js";
import type { Tier } from "./types.js";
import type { TierRuleResult } from "./policy.js";

/** The rule reads each tier's last 50 merges. */
export const TIER_RULE_SAMPLE = 50;

/** The most reverted or fixed-forward merges the rule allows in its sample. */
export const TIER_RULE_MAX_BAD = 1;

/** Tiers that never qualify, whatever their record. */
const NEVER_QUALIFY: readonly Tier[] = [4, 5];

/** The merge figures the rule reads. */
type RuleMerge = Pick<MergeEvaluation, "reverted" | "fixed_forward" | "critical" | "audited" | "explicit">;

/** A merge with a revert or a fix-forward. */
export const bad = (m: RuleMerge): boolean => m.reverted > 0 || m.fixed_forward > 0;

/** An audited merge the owner explicitly rejected. */
export const rejectedOnAudit = (m: Pick<RuleMerge, "audited" | "explicit">): boolean => m.audited && m.explicit.reject > 0;

/** What the tier rule counts as a bad merge: a revert, a fix-forward or a reject on audit. */
export const ruleBad = (m: RuleMerge): boolean => bad(m) || rejectedOnAudit(m);

/**
 * Pure, the one auto-merge rule (design 06-measurement): a tier qualifies when its last 50 merges (`last`, oldest
 * first; only the last 50 are read) hold at most 1 reverted, fixed-forward or audited-and-rejected merge and no critical verdict. Fewer than
 * 50 merges never qualify; tiers 4 and 5 never do. Auto mode's merge reads it at each merge (autoMergeRefusal).
 */
export function tierRule(tier: Tier | null, last: readonly RuleMerge[]): TierRuleResult {
  if (tier !== null && NEVER_QUALIFY.includes(tier)) return "never";
  if (last.length < TIER_RULE_SAMPLE) return "too_few";
  const sample = last.slice(-TIER_RULE_SAMPLE);
  const ok = sample.filter(ruleBad).length <= TIER_RULE_MAX_BAD && sample.every((m) => m.critical === 0);
  return ok ? "met" : "not_met";
}

/** The drop-back reads each tier's last 20 merges. */
export const DROP_BACK_SAMPLE = 20;

/** Reverted or fixed-forward merges among those 20 that drop a tier back to a person's merge. */
export const DROP_BACK_BAD = 2;

/**
 * Pure, the drop-back (design 03-risk): true when at least 2 of the tier's last 20 merges (`last`, oldest first; only
 * the last 20 are read) were reverted or fixed forward. 1 does not drop it back.
 */
export function droppedBack(last: readonly RuleMerge[]): boolean {
  return last.slice(-DROP_BACK_SAMPLE).filter(bad).length >= DROP_BACK_BAD;
}
