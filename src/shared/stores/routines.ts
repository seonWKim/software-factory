// Store contract types split out of src/core/check-page.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Cadence } from "./schedule-cadence.js";
import type { RoutineTrigger } from "./schedule.js";
import type { Timestamp, UserId } from "../types.js";

export interface Routine {
  id: string;
  name: string;
  /** The owner's instruction, given to the run as it is. */
  instruction: string;
  /** The one page the run's Browse may GET; null for none. */
  url: string | null;
  /** The schedule form: a cadence in `zone`. Null for a trigger routine. */
  schedule: Cadence | null;
  zone: string;
  /** The trigger form. Null for a scheduled routine. */
  trigger: RoutineTrigger | null;
  /** The most one run may cost before the routine pauses; null for no cap. */
  run_cap_usd: number | null;
  /** The most the routine's runs may cost in one UTC day; null for no cap. */
  daily_cap_usd: number | null;
  /** What `/approve` added to the daily cap, on `day`, and the hold item it answered (each hold raises it once). */
  cap_raise: { usd: number; day: string; hold_key: string } | null;
  paused: boolean;
  created_by: UserId;
  created_at: Timestamp;
  /** A scheduled routine's next slot; null for a trigger routine or a schedule that never falls due again. */
  next_due_at: Timestamp | null;
  /** When it last fired or skipped a slot; null before its first. */
  last_run_at: Timestamp | null;
}

export type NewRoutine = Omit<Routine, "cap_raise" | "paused" | "last_run_at">;

/** What a fire or a skip moves, conditional on the values it read. */
export interface RoutineMarks { next_due_at: Timestamp | null; last_run_at: Timestamp | null }

export type RoutinePatch = Partial<RoutineMarks & { paused: boolean }>;

/** The fields an owner may change on a routine. */
export type RoutineFields = Partial<Pick<Routine, "name" | "instruction" | "url" | "schedule" | "zone" | "trigger" | "run_cap_usd" | "daily_cap_usd">>;

/** What an edit writes: the fields changed, and the next slot a changed form moves. */
export type RoutineEdit = RoutineFields & Partial<Pick<Routine, "next_due_at">>;

export type SuggestionState = "pending" | "accepted" | "dismissed" | "snoozed";

export interface RoutineSuggestion {
  id: string;
  routine_id: string;
  /** The run that first found it. */
  run_id: string;
  text: string;
  fingerprint: string;
  /** As read now: a snooze that has run out reads as `pending`. */
  state: SuggestionState;
  /** How many later findings were this one again, skipped. */
  duplicates: number;
  snoozed_until: Timestamp | null;
  /** The item an accepted suggestion was filed as. */
  filed_ref: string | null;
  decided_by: string | null;
  decided_at: Timestamp | null;
  created_at: Timestamp;
}

/** An owner's answer to a pending suggestion: accept (with the filed item's ref), dismiss, or snooze for `snooze_ms`. */
export type SuggestionDecision =
  | { to: "accepted"; by: string; filed_ref: string }
  | { to: "dismissed"; by: string }
  | { to: "snoozed"; by: string; snooze_ms: number };

/** The routine store, on the Check a page rows of `controller_schedules` and `controller_schedule_suggestions`; times from the store's Clock. */
export interface RoutineStore {
  /** Stores `r`; an ID already stored returns the stored routine unchanged. */
  addRoutine(r: NewRoutine): Promise<Routine>;
  getRoutine(id: string): Promise<Routine | null>;
  /** Every routine, oldest first. */
  listRoutines(): Promise<Routine[]>;
  /** Applies `patch` only while the routine's marks still equal `read`: false when another write came first. */
  updateRoutine(id: string, read: RoutineMarks, patch: RoutinePatch): Promise<boolean>;
  /** Writes only the fields given, only while the routine's marks still equal `read`: false when another write came first, or with no field. */
  editRoutine(id: string, read: RoutineMarks, fields: RoutineEdit): Promise<boolean>;
  /** Removes the routine and its suggestions in one transaction; the runs on its carrier item stay. False when it was not stored. */
  deleteRoutine(id: string): Promise<boolean>;
  /** Adds `usd` to the routine's cap for `day` (a new day starts from 0), once per `hold_key`: false when already raised for it. */
  raiseRoutineCap(id: string, r: { hold_key: string; usd: number; day: string }): Promise<boolean>;
  /**
   * Stores each finding of `run_id` as a pending suggestion, in one transaction. A fingerprint the routine already
   * holds is a duplicate: not stored, its suggestion's count raised. A run's second call adds and counts nothing.
   */
  addRoutineSuggestions(routine_id: string, run_id: string, findings: readonly { fingerprint: string; text: string }[]): Promise<{ added: number; duplicates: number }>;
  /** The routine's suggestions, oldest first, each state as of now. */
  listRoutineSuggestions(routine_id: string): Promise<RoutineSuggestion[]>;
  getRoutineSuggestion(id: string): Promise<RoutineSuggestion | null>;
  /** Applies `d` only while the suggestion reads pending: false otherwise. */
  decideRoutineSuggestion(id: string, d: SuggestionDecision): Promise<boolean>;
}
