// Store contract types split out of src/core/design-learnings.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, WorkItemId } from "../types.js";

/** The closed list of kinds a line is tagged with. `other` never counts toward a proposal. */
export const DESIGN_KINDS = [
  "control_size", "spacing_layout", "component_choice", "shown_data", "wording", "colour_token", "interaction", "other",
] as const;

export type DesignKind = (typeof DESIGN_KINDS)[number];

/** Where a line came from: a `/revise` or `/reject`, an explicit `changes` verdict, a review finding, or a supersede. */
export type DesignLearningSource = "pushback" | "verdict" | "review" | "supersede";

export interface DesignLearning {
  /** `L<n>`: the store's sequence, the ID the file shows and a `supersedes` line names. */
  id: string;
  project: string;
  work_item_id: WorkItemId;
  /** Unique: the item and the comment, verdict or finding it came from, so a retried capture stores nothing. */
  capture_key: string;
  source: DesignLearningSource;
  /** What was built: the item's title. */
  built: string;
  /** What the owner said, or the review finding's text; a supersede's reason. One line, scanned before storing. */
  words: string;
  /** The page it was about: `web/src/pages/<page>`'s name, else `web`. */
  page: string;
  /** Null until the improve run tags it; a supersede line has none. */
  kind: DesignKind | null;
  at: Timestamp;
  /** A supersede line: the ID of the line it takes out of the read. */
  supersedes: string | null;
  /** The supersede line that took this one out of the read. */
  superseded_by: string | null;
  /** The improve run's batch that appended it to the file; null until taken. */
  batch: string | null;
}

export type NewDesignLearning = Omit<DesignLearning, "id" | "kind" | "superseded_by" | "batch">;

/** The store's design learnings (one table, `controller_design_learnings`). */
export interface DesignLearningStore {
  /** Stores the line once per `capture_key`; a supersede also marks the line it names. Returns the stored line. */
  recordDesignLearning(input: NewDesignLearning): Promise<{ line: DesignLearning; created: boolean }>;
  /** Every line of `project`, oldest first. */
  listDesignLearnings(project: string): Promise<DesignLearning[]>;
  /** Sets the kind of an untagged line; false when it had one. */
  setDesignLearningKind(id: string, kind: DesignKind): Promise<boolean>;
  /** Marks the lines `ids` appended by the improve run `batch`; a line marked already keeps its batch. */
  markDesignLearningBatch(ids: readonly string[], batch: string): Promise<void>;
}
