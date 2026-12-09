// Store contract types split out of src/core/interpret.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, WorkItemId } from "../types.js";
import type { CommandName } from "./command-specs.js";

export type CommandProposalStatus = "pending" | "applied" | "refused" | "cancelled";

export interface NewCommandProposal {
  /** One per plain-language reply. Letters, digits and `_` only, so a button value `<id>:<index>` splits on `:`. */
  proposal_id: string;
  /** The command's place in the reply, from 0. */
  idx: number;
  /** The item the command is for (any open item, not only the thread's). */
  work_item_id: WorkItemId;
  command: CommandName;
  /** The text after the command word; "" for none. */
  args: string;
  /** Who wrote the message, `<provider>:<subject>` (a Slack user as `slack:<id>`), never a display name. */
  author_id: string;
}

export interface CommandProposal extends NewCommandProposal {
  status: CommandProposalStatus;
  /** The factory user who confirmed or cancelled it; null while pending. */
  answered_by: string | null;
  /** Why it was refused at confirm time; null unless refused. */
  refusal: string | null;
  created_at: Timestamp;
  answered_at: Timestamp | null;
}

/** The store's proposal methods, part of FactoryStore; implemented once in the shared SQL store. */
export interface CommandProposalStore {
  /** Inserts each row whose (proposal_id, idx) is not stored, `pending`; a stored one is left as it is. How many it inserted. */
  recordCommandProposals(rows: readonly NewCommandProposal[]): Promise<number>;
  /** The rows of one proposal, in index order; [] for an unknown ID. Read-only. */
  listCommandProposals(proposal_id: string): Promise<CommandProposal[]>;
  /**
   * Moves row (proposal_id, idx) from status `from` to `to`, recording who answered, when, and the refusal (`to`
   * refused). Conditional on the stored status being `from`: false, and nothing written, when it is not.
   */
  answerCommandProposal(a: {
    proposal_id: string; idx: number; from: CommandProposalStatus; to: CommandProposalStatus; answered_by: string; refusal?: string;
  }): Promise<boolean>;
}
