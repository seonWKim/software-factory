// The one computer run slot (design 05-computer-use): the store methods of ComputerRunStore over
// controller_computer_runs, kept out of sql-factory-store.ts so that file stays within its line budget. One row, slot
// `desktop`: a claim is a conditional update that takes it only once its lease has expired, or the insert of the first
// row; the lease is the store's Clock time. Safe to run twice: a second claim while the lease is live writes nothing.
// The end of a goal run goes to controller_computer_goal_screenshots, one row per run, and its result to
// controller_activity in the same transaction, so a second finish of one run writes neither. Each step that ran goes to
// controller_computer_goal_steps, one append-only row per (run, step), so the chat can show a run's progress live.
// Each skip-list check records the app in front on the slot row (front_app), so computer.agent-active tells the Chrome
// extension a run is active only while Google Chrome is in front.

import type { Timestamp } from "../../../shared/types.js";
import type { Screenshot } from "../../../interfaces/computer.js";
import type { ComputerGoalEnd, ComputerGoalRecord, ComputerGoalStep, ComputerGoalStepRow, ComputerRunStore, LiveComputerRun } from "../../../interfaces/factory-store.js";
import type { SqlDriver } from "../../../state/index.js";
import { insertActivity } from "./activity.js";
import { type StoreTime, insertOnce } from "./store-steps.js";

const TABLE = "controller_computer_runs";
const GOALS = "controller_computer_goal_screenshots";
const STEPS = "controller_computer_goal_steps";
/** The one desktop the factory acts on. */
const SLOT = "desktop";

/** Takes the slot for `run_id` while it is free or its lease has expired; false while another run's lease is live. */
export function claimComputerRun(db: SqlDriver, time: StoreTime, c: Parameters<ComputerRunStore["claimComputerRun"]>[0]): Promise<boolean> {
  const now = time.now(), expires = time.after(c.lease_ms);
  return db.transaction(async (tx) => {
    const taken = await tx.run(`UPDATE ${TABLE} SET run_id = ?, claimed_at = ?, expires_at = ?, front_app = NULL WHERE slot = ? AND expires_at <= ?`, [c.run_id, now, expires, SLOT, now]);
    if (taken > 0) return true;
    return insertOnce(db, tx, `INSERT INTO ${TABLE} (slot, run_id, claimed_at, expires_at) VALUES (?, ?, ?, ?)`, [SLOT, c.run_id, now, expires]);
  });
}

/** Frees the slot when `run_id` holds it (its lease ends now); false when it holds none. */
export async function releaseComputerRun(db: SqlDriver, time: StoreTime, run_id: string): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET expires_at = ? WHERE slot = ? AND run_id = ? AND expires_at > ?`, [time.now(), SLOT, run_id, time.now()])) > 0;
}

/** The run that holds the slot with a live lease (the store's Clock), or null when it is free. */
export async function activeComputerRun(db: SqlDriver, time: StoreTime): Promise<string | null> {
  const [r] = await db.all(`SELECT run_id FROM ${TABLE} WHERE slot = ? AND expires_at > ?`, [SLOT, time.now()]);
  return r ? String(r.run_id) : null;
}

/** Records `front_app`, the app in front at the last skip-list check of `run_id`, while it holds a live lease; false otherwise. */
export async function setComputerRunFrontApp(db: SqlDriver, time: StoreTime, run_id: string, front_app: string | null): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET front_app = ? WHERE slot = ? AND run_id = ? AND expires_at > ?`, [front_app, SLOT, run_id, time.now()])) > 0;
}

/** The run holding the slot with a live lease: when it was claimed, when its lease ends and its last front app; null when free. */
export async function liveComputerRun(db: SqlDriver, time: StoreTime): Promise<LiveComputerRun | null> {
  const [r] = await db.all(`SELECT claimed_at, expires_at, front_app FROM ${TABLE} WHERE slot = ? AND expires_at > ?`, [SLOT, time.now()]);
  return r ? { since: String(r.claimed_at) as Timestamp, ends_at: String(r.expires_at) as Timestamp, front_app: r.front_app === null ? null : String(r.front_app) } : null;
}

/** Appends step `s.step` of goal run `s.run_id` at the store's time, once; false when that step is already stored. */
export function appendComputerGoalStep(db: SqlDriver, time: StoreTime, s: ComputerGoalStep): Promise<boolean> {
  const shot = s.screenshot;
  return db.transaction((tx) => insertOnce(db, tx, `INSERT INTO ${STEPS} (run_id, step, words, image, width, height, at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    s.run_id, s.step, s.words, shot?.image ?? null, shot?.width ?? null, shot?.height ?? null, time.now(),
  ]));
}

/** The stored steps of goal run `run_id`, by step number, without their images. */
export async function listComputerGoalSteps(db: SqlDriver, run_id: string): Promise<ComputerGoalStepRow[]> {
  const rows = await db.all(`SELECT step, words, at, image IS NOT NULL AS shot FROM ${STEPS} WHERE run_id = ? ORDER BY step`, [run_id]);
  return rows.map((r) => ({ step: Number(r.step), words: String(r.words), at: String(r.at) as Timestamp, has_screenshot: Number(r.shot) === 1 }));
}

/** The screenshot stored with step `step` of goal run `run_id`, or null when that step has none. */
export async function getComputerGoalStepScreenshot(db: SqlDriver, run_id: string, step: number): Promise<Screenshot | null> {
  const [r] = await db.all(`SELECT image, width, height FROM ${STEPS} WHERE run_id = ? AND step = ?`, [run_id, step]);
  return r && r.image !== null ? { image: String(r.image), width: Number(r.width), height: Number(r.height) } : null;
}

/** Stores the end of goal run `f.run_id` and its one activity row, once; false when the run already ended. */
export function finishComputerGoal(db: SqlDriver, time: StoreTime, f: ComputerGoalEnd): Promise<boolean> {
  const now = time.now(), shot = f.screenshot;
  return db.transaction(async (tx) => {
    const created = await insertOnce(db, tx, `INSERT INTO ${GOALS} (run_id, status, reason, image, width, height, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
      f.run_id, f.status, f.reason, shot?.image ?? null, shot?.width ?? null, shot?.height ?? null, now,
    ]);
    if (created) await insertActivity(tx, now, { actor_id: f.actor_id, kind: "computer_goal", subject: f.run_id, outcome: f.status, reason: f.reason ?? f.goal, ref: null });
    return created;
  });
}

/** The end of goal run `run_id`, or null before it ended. */
export async function getComputerGoal(db: SqlDriver, run_id: string): Promise<ComputerGoalRecord | null> {
  const [r] = await db.all(`SELECT * FROM ${GOALS} WHERE run_id = ?`, [run_id]);
  if (!r) return null;
  const screenshot = r.image === null ? null : { image: String(r.image), width: Number(r.width), height: Number(r.height) };
  return { run_id: String(r.run_id), status: r.status === "done" ? "done" : "stopped", reason: r.reason === null ? null : String(r.reason), screenshot, finished_at: String(r.finished_at) as Timestamp };
}
