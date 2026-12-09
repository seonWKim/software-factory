// Store contract types split out of src/core/standing.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { StandingGate, Tier, Timestamp, UserId } from "../types.js";

/** Turned on (`add`, creating the row if none), turned off (`pause`), the threshold changed (`edit`), the row deleted (`remove`). */
export type StandingChangeAction = "add" | "pause" | "edit" | "remove";

/** The rule row's state, or the threshold, before or after a change. */
export type StandingChangeValue = { enabled: boolean } | { threshold: number };

/** One change as written: `actor` is the user ID of who made it, never a display name. `before` null: no row; `after` null: removed. */
export interface NewStandingRuleChange {
  gate: StandingGate;
  tier: Tier;
  action: StandingChangeAction;
  before: StandingChangeValue | null;
  after: StandingChangeValue | null;
  actor: UserId;
}

export interface StandingRuleChange extends NewStandingRuleChange {
  seq: number;
  at: Timestamp;
}

/** The change-record methods of the store, part of FactoryStore; `putStandingRule` writes its own record too. */
export interface StandingChangeStore {
  /** Deletes the rule row of (gate, tier) and records `remove` in one transaction; false, with nothing written, when there is no row. */
  deleteStandingRule(input: { gate: StandingGate; tier: Tier; actor: UserId }): Promise<boolean>;
  /** Records one change that is not a rule-row write (the threshold edit). */
  recordStandingRuleChange(input: NewStandingRuleChange): Promise<StandingRuleChange>;
  /** Every change, oldest first. */
  listStandingRuleChanges(): Promise<StandingRuleChange[]>;
}
