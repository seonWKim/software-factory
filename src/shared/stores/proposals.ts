// Store contract types split out of src/core/proposals.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { SourceRef, Timestamp, UserId } from "../types.js";

/**
 * `watching`: under `distill.min_cases`. `skipped`: past the cap, or its draft or replay failed (`reason`). `withheld`: the
 * G5 scan flagged its item body or record, kept with its rules only. `pending` waits for a verdict; `held` was held
 * and may still be promoted or rejected; `promoted` and `rejected` are decided for good.
 */
export type ProposalState = "watching" | "skipped" | "withheld" | "pending" | "held" | "promoted" | "rejected";

export const PROPOSAL_VERDICTS = ["promote", "reject", "hold"] as const;

export type ProposalVerdict = (typeof PROPOSAL_VERDICTS)[number];

/** One golden replay of the review cases: each case's verdict, and the rates (null: no completed case of that kind). */
export interface GoldenEvidence {
  cases: { id: string; expect: "should_flag" | "should_pass"; verdict: "bug" | "pass" | "errored" }[];
  catch_rate: number | null;
  false_alarm_rate: number | null;
}

export interface NewProposal {
  project: string;
  report_id: string;
  pattern_key: string;
  error_code: string;
  run_count: number;
  file: string;
  state: ProposalState;
  reason?: string | null;
  /** The model's one-line reason for the change (unverified). */
  why?: string | null;
  diff?: string | null;
  before?: GoldenEvidence | null;
  after?: GoldenEvidence | null;
  rules?: string[] | null;
  /** The diff touches a GATE_PATHS path: its fix waits for a person's merge. */
  needs_human_merge: boolean;
}

export interface Proposal extends Required<NewProposal> {
  id: string;
  decided_by: UserId | null;
  decided_at: Timestamp | null;
  filed_ref: SourceRef | null;
  created_at: Timestamp;
}

/** The proposals table (SQLite only). Each write is conditional, so a retry or a second replica changes nothing more. */
export interface ProposalStore {
  /** Inserts the proposal of (report, pattern key) unless it is stored; returns the stored one either way. */
  recordProposal(p: NewProposal): Promise<{ proposal: Proposal; created: boolean }>;
  getProposal(id: string): Promise<Proposal | null>;
  /** Newest first. `unfiled`: only those with no filed item. */
  listProposals(q: { project?: string; report_id?: string; state?: ProposalState; unfiled?: boolean; limit?: number }): Promise<Proposal[]>;
  /** The verdict, only on a `pending` proposal (or a `held` one, by promote or reject); false: nothing changed. */
  decideProposal(id: string, verdict: ProposalVerdict, by: UserId): Promise<boolean>;
  /** Takes the filing of a promoted, unfiled proposal unless another caller took it under `wait_ms` ago. */
  claimProposalFiling(id: string, wait_ms: number): Promise<boolean>;
  setProposalFiledRef(id: string, ref: SourceRef): Promise<void>;
}
