// Store contract types split out of src/core/schedule.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Cadence } from "./schedule-cadence.js";
import type { Timestamp, UserId } from "../types.js";

/** The triggers a routine may run on: `merge`, a change merged into the base branch since the routine's last run. */
export const ROUTINE_TRIGGERS = ["merge"] as const;

 export type RoutineTrigger = (typeof ROUTINE_TRIGGERS)[number];

/** What a claim made of a due occurrence: fired to run, refused (still running), skipped (busy) or held at a checkpoint (over its token cap). */
export type ClaimOutcome = "fired" | "refused" | "skipped" | "checkpoint";

/** A run row's outcome: its claim's, or `rejected` once the owner rejected a held checkpoint. */
export type ScheduleOutcome = ClaimOutcome | "rejected";

/** What a schedule does with a due occurrence claimed late or while busy: `catch_up` fires it once, `skip` drops it. */
export type MissedRule = "catch_up" | "skip";

/**
 * What a fired occurrence does: file one work item, run one read-only agent, file the feedback agent's tasks, queue
 * the daily improve run of its slot's UTC day, queue a routine run (Check a page, src/core/check-page.ts), post the
 * owner's summary (src/core/summary.ts), write suggestions from activity events (`suggest`), or hold recorded steps and post their confirm card (`automation`, added only by Save as schedule). Stored and routed; schedule add and edit
 * (and the HTTP routes) write every kind but SETUP_ONLY_KINDS and `automation` (refused as unknown), and name `check_page` `check-page` (SCHEDULE_WRITE_WORDS). */
export type ScheduleActionKind = "build" | "agent" | "feedback" | "improve" | "check_page" | "summary" | "suggest" | "automation";

/** A schedule's action: its kind and its settings (build `title`, `body`; agent `prompt`; feedback `prompt`, `max_tasks`; check_page `instruction`, `url`, read from the row's own columns). */
export interface ScheduleActionSpec {
  kind: ScheduleActionKind;
  settings: Readonly<Record<string, unknown>>;
}

/** The runs a token cap counts: `day`, those whose occurrence falls on the UTC date of the slot claimed; `lifetime`, all. */
export type TokenPeriod = "day" | "lifetime";

export interface Schedule {
  id: string;
  title: string;
  /** Null for a Check a page row with a trigger instead (a routine's trigger form). */
  cadence: Cadence | null;
  /** IANA zone name: the cadence's wall clock. */
  zone: string;
  /** The owner's user ID, never a display name. */
  created_by: UserId;
  created_at: Timestamp;
  /** The occurrence the next claim takes; null when the cadence never falls due again. */
  next_due_at: Timestamp | null;
  /** When the fired occurrence started; null while idle. */
  running_since: Timestamp | null;
  /** `skip`: a due occurrence claimed more than a tick late, or while SKIP_WHEN_BUSY_THRESHOLD implement runs are queued, is skipped; `catch_up` when unset. */
  missed_rule: MissedRule;
  /** What a fired occurrence does; null: none, and the selected ScheduleAction refuses it. */
  action: ScheduleActionSpec | null;
  /** Tokens its runs may use in its `token_period`; null: SCHEDULE_TOKEN_CAP. */
  token_cap: number | null;
  /** The runs its token cap counts; null (stored before the period existed) resolves from the cadence (tokenPeriod). */
  token_period: TokenPeriod | null;
  /** A Check a page row's trigger form (a routine's); null with a cadence. */
  trigger: RoutineTrigger | null;
  /** The most one run may cost in USD; null for no cap. */
  run_cap_usd: number | null;
  /** The most its runs may cost in one UTC day, in USD; null for no cap. */
  daily_cap_usd: number | null;
  /** What `/approve` added to the daily cap, on `day`, and the hold item it answered. */
  cap_raise: { usd: number; day: string; hold_key: string } | null;
  /** Paused by a run over its run cap (a Check a page row); a schedule's pause clears `next_due_at` instead. */
  paused: boolean;
  /** When it last fired or skipped a slot; null before its first. */
  last_run_at: Timestamp | null;
}

/** The fields a new row may leave out: each defaults to off, none or null. */
export type Defaulted = "running_since" | "missed_rule" | "action" | "token_cap" | "token_period" | "trigger" | "run_cap_usd" | "daily_cap_usd" | "cap_raise" | "paused" | "last_run_at";

export type NewSchedule = Omit<Schedule, Defaulted> & Partial<Pick<Schedule, Exclude<Defaulted, "running_since">>>;

/** One row per claimed occurrence, unique per (schedule_id, occurrence_at). */
export interface ScheduleRun {
  schedule_id: string;
  /** The slot it was due for, not the time it was claimed. */
  occurrence_at: Timestamp;
  outcome: ScheduleOutcome;
  recorded_at: Timestamp;
  /** The queued implement runs a `skipped` occurrence saw; absent on every other outcome. */
  queued_implement_runs?: number;
  /** The action's result, egress-scanned; absent until the action recorded one. */
  output?: string;
  /** Tokens its model calls used, summed over every time it ran; absent until recorded. */
  tokens?: number;
  /** Their cost in USD as the harness reported it; absent when none was reported. */
  cost_usd?: number;
}

export interface ScheduleClaim {
  schedule_id: string;
  /** The `next_due_at` the worker read; the claim applies only while it is still stored. */
  occurrence_at: Timestamp;
  next_due_at: Timestamp | null;
  outcome: ClaimOutcome;
  /** Stored on the run row of a `skipped` claim. */
  queued_implement_runs?: number;
}

/**
 * The claim of a Check a page occurrence (design 08-schedules): its marks move from `read` to `marks` (a trigger row
 * has no `next_due_at` to claim on), `fired` or held at a `checkpoint`, with the run row for `occurrence_at`.
 */
export interface CheckPageClaim {
  schedule_id: string;
  occurrence_at: Timestamp;
  read: Pick<Schedule, "next_due_at" | "last_run_at">;
  marks: Pick<Schedule, "next_due_at" | "last_run_at">;
  outcome: "fired" | "checkpoint";
}

/** What an action's run used, added to its run row. */
export interface ScheduleRunResult {
  output: string;
  tokens: number;
  cost_usd: number | null;
}

/** The store's schedule methods, part of FactoryStore. */
export interface ScheduleStore {
  /** Inserts the schedule unless its ID is stored (a Check a page row's `instruction` and `url` in their columns); returns the stored row either way. */
  addSchedule(s: NewSchedule): Promise<Schedule>;
  /** Every schedule, oldest first; no Check a page row unless `check_pages` (the CLI's list and every write's read). Read-only. */
  listSchedules(opts?: { check_pages?: boolean }): Promise<Schedule[]>;
  /** Schedules whose `next_due_at` is at or before `due_by`, earliest first; no Check a page row. Read-only. */
  listDueSchedules(due_by: Timestamp): Promise<Schedule[]>;
  /** Every Check a page row (action `check_page`, its settings `instruction` and `url`), oldest first: what the due list leaves out. Read-only. */
  listCheckPages(): Promise<Schedule[]>;
  /**
   * One transaction: moves a Check a page row's marks only while they still equal `c.read` (another pass or a routine
   * write since then: null, nothing stored), and stores its run row. Never sets `running_since`.
   */
  claimCheckPage(c: CheckPageClaim): Promise<ScheduleRun | null>;
  /**
   * One conditional update: moves `next_due_at` from `occurrence_at` to `next_due_at` only while the schedule is
   * idle (`fired`, which also sets `running_since`, or `skipped` and `checkpoint`, which do not) or running
   * (`refused`), and stores the run row in the same transaction. Null when the claim was lost: another worker
   * moved it first, or the schedule changed state.
   */
  claimScheduleOccurrence(c: ScheduleClaim): Promise<ScheduleRun | null>;
  /** Clears `running_since` only while it is still `running_since`; false when it was not. */
  endScheduleRun(schedule_id: string, running_since: Timestamp): Promise<boolean>;
  /** Every run row of the schedule, oldest occurrence first. Read-only. */
  listScheduleRuns(schedule_id: string): Promise<ScheduleRun[]>;
  /** Implement runs waiting to be claimed (status `queued`). Read-only. */
  countQueuedImplementRuns(): Promise<number>;
  /** Sets the run's output and adds its tokens and cost to what the row holds (a rerun's model calls count too). */
  recordScheduleRunResult(schedule_id: string, occurrence_at: Timestamp, r: ScheduleRunResult): Promise<void>;
  /** The tokens the schedule's runs used, summed; with `day` (a UTC date, `2026-11-25`), only the runs whose occurrence falls on it. Read-only. */
  scheduleTokensUsed(schedule_id: string, day?: string): Promise<number>;
  /** Every run row held at a checkpoint, oldest first. Read-only. */
  listHeldScheduleRuns(): Promise<ScheduleRun[]>;
  /**
   * One transaction: moves the held run to `fired` and sets the schedule's `token_cap` and `running_since`, only
   * while the run is still held and the schedule idle. Returns the `running_since` it set; null when it did not.
   */
  resumeHeldScheduleRun(schedule_id: string, occurrence_at: Timestamp, token_cap: number): Promise<Timestamp | null>;
  /** Moves the held run to `rejected` only while it is still held; false when it was not. */
  rejectHeldScheduleRun(schedule_id: string, occurrence_at: Timestamp): Promise<boolean>;
  /**
   * One UPDATE: sets only the patch's fields, only while `next_due_at` is still `read` (IS NULL when null), so an edit,
   * pause, resume or run loses to a claim or another write made since its read. False when no row changed.
   */
  updateSchedule(id: string, read: Timestamp | null, patch: SchedulePatch): Promise<boolean>;
  /**
   * One transaction: removes the schedule and its suggestions, so nothing of it comes due again, and ends its runs held
   * at a checkpoint as `rejected`; its other run rows stay readable and no item is touched. A run in flight finishes
   * (its end changes no row). False when no schedule had the ID.
   */
  deleteSchedule(id: string): Promise<boolean>;
  /** The store's Clock's time: the `now` the CLI's schedule writes decide at (the CLI has no Clock of its own). */
  scheduleNow(): Timestamp;
}

/** The fields an edit, pause, resume or run may change (a Check a page row's caps and `paused` too). */
export type SchedulePatch = Partial<Pick<NewSchedule, "title" | "cadence" | "zone" | "next_due_at" | "missed_rule" | "action" | "token_cap" | "run_cap_usd" | "daily_cap_usd" | "paused">>;
