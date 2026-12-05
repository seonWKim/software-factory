// A desktop goal run's progress as the owner reads it (design 05-computer-use, goal runs; owner feedback 2026-12-05:
// "what the computer use is doing should be printed out in the chat"): computer.progress answers it for a held
// `computer run` write, and the chat polls it under the held write's box after Confirm. Read only, from what the run
// stores: its steps (controller_computer_goal_steps, one row per step as it happens), its end
// (controller_computer_goal_screenshots) and the run slot's live lease (controller_computer_runs). Like computer-run.ts
// it imports nothing but types, so scripts/gen-api.mjs loads it with Node's type stripping.

import type { ComputerGoalStepRow, ComputerRunStore } from "../interfaces/factory-store.js";

/**
 * waiting: not started yet (pending, or confirmed and not yet picked up). running: it holds the run slot. done: the
 * model said the goal is reached. failed: a cap, a guard, the model or an action stopped it, or it ended without a
 * result. cancelled: the held write was cancelled or refused, so nothing ran.
 */
export const PROGRESS_STATUSES = ["waiting", "running", "done", "failed", "cancelled"] as const;
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

export interface GoalProgress {
  status: ProgressStatus;
  /** Each step that ran, by step number: when, the action in plain words, and whether a screenshot was saved with it. */
  steps: { step: number; at: string; words: string; screenshot: boolean }[];
  /** The end in plain words once it ended (done, failed or cancelled), else null. */
  result: string | null;
  /** Whether the run's end stored a last screenshot (computer.screenshot without a step). */
  end_screenshot: boolean;
}

export const NOT_RUN = "It was cancelled or refused, so nothing ran.";
export const REACHED = "The goal was reached.";
export const NO_RESULT = "The run ended without a result; the factory may have restarted during it.";

/** The goal run of held write `held_id` (computer.goal's run id). */
export const goalRunId = (held_id: string): string => `cg_${held_id}`;

const shown = (rows: readonly ComputerGoalStepRow[]): GoalProgress["steps"] => rows.map((r) => ({ step: r.step, at: r.at, words: r.words, screenshot: r.has_screenshot }));

/** The progress of the goal run of held write `held` (its id and status). */
export async function goalProgress(store: ComputerRunStore, held: { id: string; status: string }): Promise<GoalProgress> {
  const run_id = goalRunId(held.id);
  const [rows, end] = await Promise.all([store.listComputerGoalSteps(run_id), store.getComputerGoal(run_id)]);
  const steps = shown(rows);
  if (end) {
    const done = end.status === "done";
    return { status: done ? "done" : "failed", steps, result: end.reason ?? (done ? REACHED : NO_RESULT), end_screenshot: end.screenshot !== null };
  }
  const at = (status: ProgressStatus, result: string | null = null): GoalProgress => ({ status, steps, result, end_screenshot: false });
  if (held.status === "refused") return at("cancelled", NOT_RUN);
  if (held.status !== "confirmed") return at("waiting");
  if ((await store.activeComputerRun()) === run_id) return at("running");
  // Confirmed, not holding the slot and no end stored: not picked up yet, or (with steps) its process ended mid-run.
  return steps.length > 0 ? at("failed", NO_RESULT) : at("waiting");
}
