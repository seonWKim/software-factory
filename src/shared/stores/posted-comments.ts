// Store contract types split out of src/interfaces/factory-store.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp } from "../types.js";

export interface PostedComment {
  source_id: string;
  marker: string;
  /** Null on a row that only counts failed posts. */
  comment_id: string | null;
  url: string | null;
  body_hash: string | null;
  /** Failed posts since the last one that went through. */
  attempts: number;
  /** When the next post may be tried; null with no failures. */
  next_attempt_at: Timestamp | null;
}

/** The store reads reactions need (issue #524), on the posted-comment records; read-only, no schema change. */
export interface PostedCommentReads {
  /**
   * The posted records whose comment ID is `comment_id`, oldest first (a chat message's ts can be recorded under more
   * than one marker, e.g. its button update). Rows of failed posts only are never returned.
   */
  listPostedCommentsById(comment_id: string): Promise<PostedComment[]>;
  /**
   * The comments posted on sources whose id starts with `source_prefix` (e.g. `owner/name#`) in the last `within_ms`
   * by the store clock, oldest first. Rows of failed posts only are never returned.
   */
  listPostedComments(source_prefix: string, within_ms: number): Promise<PostedComment[]>;
}
