// Store contract types split out of src/interfaces/factory-store.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { RunId, Timestamp } from "../types.js";

export interface ResetSettingInput { key: string; project: string; actor: string }

/** One learned value. `value` is JSON text. */
export interface LearnedSetting {
  project: string;
  key: string;
  value: string;
  updated_at: Timestamp;
}

/** One audit row of a learned write or reset. `old_value` null: none was stored. `new_value` null: a reset. */
export interface LearnedSettingChange {
  seq: number;
  project: string;
  key: string;
  old_value: string | null;
  new_value: string | null;
  /** The failed runs the value was learned from; empty for a reset. */
  evidence_run_ids: RunId[];
  /** The end of the improve window it was learned from; null for a reset. */
  window_end: Timestamp | null;
  actor: string;
  at: Timestamp;
}

export interface SetLearnedSettingInput {
  project: string;
  key: string;
  /** The stored value (JSON text) the write expects to replace; null: none. */
  expected: string | null;
  /** JSON text. */
  value: string;
  evidence_run_ids: RunId[];
  window_end: Timestamp;
  actor: string;
}

/** The store's learned-settings methods; part of FactoryStore. */
export interface LearnedSettingsStore {
  /** The learned value of (project, key), or null. Read-only. */
  getLearnedSetting(project: string, key: string): Promise<LearnedSetting | null>;
  /** Every learned value, ordered by project, then key. Read-only. */
  listLearnedSettings(): Promise<LearnedSetting[]>;
  /**
   * Stores a learned value when the stored one is still `expected` (null: none) and no audit row exists for
   * (project, key, window_end), with one audit row in the same transaction. Null, with nothing written, otherwise.
   */
  setLearnedSetting(input: SetLearnedSettingInput): Promise<LearnedSettingChange | null>;
  /** Deletes the learned value of (project, key) with one audit row (`new_value` null, no window). Null when none. */
  resetLearnedSetting(input: ResetSettingInput): Promise<LearnedSettingChange | null>;
  /** Audit rows, newest first, at most `limit`. Read-only. */
  listLearnedSettingChanges(limit: number): Promise<LearnedSettingChange[]>;
}
