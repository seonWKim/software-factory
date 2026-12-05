// The owner's answer to an accepted suggestion's confirm card (design 08-schedules-actions, phase 1 of
// local-task-tk_e51d0a15), which automation.run (src/api/capabilities/automation.ts) calls: confirm, save_task,
// save_schedule or cancel on the held write (`automation run`, controller_held_writes) that stores the recorded steps.
// Nothing runs before Confirm. Each answer claims the held write with one conditional update, so it runs once whoever
// asks twice: Cancel refuses it, Save as task, Save as schedule and Confirm confirm it; a save the store refuses moves
// it back to refused. Confirm checks every stored step first, through BrowseSteps (the browse guards, the secret rule,
// a value for each input or select, and the egress scanner): one refused step answers 409 naming it, and nothing is
// handed over. Then it queues the run as one pending run with its steps and hands the selected step browser that run's
// ID, the checked steps and their values; core launches no browser. The steps run in the owner's own Chrome (the
// owner's answer, 2026-12-04); the result comes back through the pending-run routes, not here.

import type { EgressScanner } from "../interfaces/egress-scanner.js";
import type { HeldWriteAnswers, PendingRunStore } from "../interfaces/factory-store.js";
import type { AutomationChat, AutomationStep, StepBrowser } from "../interfaces/step-browser.js";
import { asksSecret, needsValue, stepsRefusal } from "./tools/browse-steps.js";

/** Why Confirm runs nothing with no step browser selected. */
export const NO_STEP_BROWSER = "no step browser is selected (plugins.step_browser), so nothing ran";

/** Why Confirm runs nothing with no activity source selected: no paired extension could claim the run. */
export const NO_ACTIVITY_SOURCE = "no activity source is selected (plugins.activity_source), so no extension can claim the run and nothing ran";

/** Why Confirm answers 409 when the step browser reports the run not claimed. */
export const NOT_CLAIMED = "no extension claimed the run, so nothing ran";

/** The answers a confirm card offers; automation.run's input schema lists them. */
export type AutomationAnswer = "confirm" | "save_task" | "save_schedule" | "cancel";

export interface AutomationDeps {
  store: HeldWriteAnswers & Pick<PendingRunStore, "enqueuePendingRun">;
  scanner: EgressScanner;
  chat: AutomationChat;
  /** The selected step browser, built on Confirm only; null when none is selected. */
  browser(): Promise<StepBrowser | null>;
  /** Whether `plugins.activity_source` selects a source, whose paired extension claims the run. */
  activitySource: boolean;
  /** The held write's steps (one JSON step per argument), in order. */
  steps(args: readonly string[]): AutomationStep[];
  /** Saves held write `held` as one task (tasks.create): the task's ID, or the refusal. */
  saveTask(held: { id: string; key: string; args: string[] }): Promise<{ task_id: string } | { refuse: string }>;
  /** Saves held write `held` as one automation schedule (the store's addSchedule): the schedule's ID, or the refusal. */
  saveSchedule(held: { id: string; key: string; args: string[] }): Promise<{ schedule_id: string } | { refuse: string }>;
  signal?: AbortSignal;
}

export interface AutomationInput {
  id: string;
  answer: AutomationAnswer;
  /** The values the owner gave for steps that type into a field, by step number (from 1). */
  values?: readonly { step: number; value: string }[];
}

export type AutomationResult =
  | { state: "refused"; status: number; reason: string }
  | { state: "cancelled" }
  | { state: "saved"; task_id: string }
  | { state: "scheduled"; schedule_id: string }
  | { state: "needs_values"; steps: number[]; posted: boolean }
  | { state: "running"; run_id: string };

/** The held write's command (shared/step-browser.ts AUTOMATION_COMMAND: shared/ is not core's to import). */
const COMMAND = "automation run";

const refused = (status: number, reason: string): AutomationResult => ({ state: "refused", status, reason });

/** Posts once by key; false while the chat is down (the answer still carries what it would have said). */
async function post(d: AutomationDeps, p: Parameters<AutomationChat["post"]>[0]): Promise<boolean> {
  try {
    await d.chat.post(p);
    return true;
  } catch {
    return false;
  }
}

/** Answers the confirm card of held write `i.id`. */
export async function answerAutomation(d: AutomationDeps, i: AutomationInput): Promise<AutomationResult> {
  const held = await d.store.getHeldWrite(i.id);
  if (!held || held.command !== COMMAND) return refused(404, "No such automation.");
  if (held.status !== "pending") return refused(409, `This automation was already answered (${held.status}).`);
  if (i.answer === "cancel") return (await d.store.answerHeldWrite({ id: held.id, from: "pending", to: "refused" })) ? { state: "cancelled" } : refused(409, "This automation was already answered.");
  const steps = d.steps(held.args);
  if (steps.length === 0) return refused(409, "This automation holds no steps.");
  if (i.answer === "save_task" || i.answer === "save_schedule") {
    if (!(await d.store.answerHeldWrite({ id: held.id, from: "pending", to: "confirmed" }))) return refused(409, "This automation was already answered.");
    const saved = i.answer === "save_task" ? await d.saveTask(held) : await d.saveSchedule(held).catch((e: unknown) => ({ refuse: `the schedule was not stored: ${e instanceof Error ? e.message : String(e)}` }));
    if ("task_id" in saved) return { state: "saved", task_id: saved.task_id };
    if ("schedule_id" in saved) return { state: "scheduled", schedule_id: saved.schedule_id };
    await d.store.answerHeldWrite({ id: held.id, from: "confirmed", to: "refused" });
    return refused(409, saved.refuse);
  }
  const browser = await d.browser();
  if (!browser) return refused(409, NO_STEP_BROWSER);
  if (!d.activitySource) return refused(409, NO_ACTIVITY_SOURCE);
  const values = new Map((i.values ?? []).map((v) => [v.step, v.value]));
  const missing = steps.flatMap((s, n) => (needsValue(s) && !asksSecret(s) && !values.has(n + 1) ? [n + 1] : []));
  if (missing.length > 0) {
    const text = [`Automation ${held.id} needs a value before it runs; nothing was typed.`, ...missing.map((n) => `Step ${n}: ${steps[n - 1]!.action} ${steps[n - 1]!.role} "${steps[n - 1]!.name}" on ${steps[n - 1]!.url}`), "Answer Confirm with a value for each."].join("\n");
    const posted = (await d.scanner.scan("comment", text)).clean && (await post(d, { key: `automation:${held.id}:ask:${missing.join(",")}`, text, buttons: [] }));
    return { state: "needs_values", steps: missing, posted };
  }
  const refusal = await stepsRefusal(d.scanner, steps, values);
  if (refusal) return refused(409, `Step ${refusal.step} may not run: ${refusal.reason}. Nothing ran.`);
  if (!(await d.store.answerHeldWrite({ id: held.id, from: "pending", to: "confirmed" }))) return refused(409, "This automation was already answered.");
  return handOff(d, held.id, steps, values, browser);
}

/** Queues the checked `steps` and their typed values as one pending run and hands it to `browser`: running once a source claimed it. */
async function handOff(d: AutomationDeps, id: string, steps: readonly AutomationStep[], values: ReadonlyMap<number, string>, browser: StepBrowser): Promise<AutomationResult> {
  const typed = steps.flatMap((s, n) => (needsValue(s) ? [{ step: n + 1, value: values.get(n + 1)! }] : []));
  const { run } = await d.store.enqueuePendingRun({ held_id: id, steps: [...steps], values: typed });
  try {
    const out = await browser.run({ run_id: run.id, steps, values: typed, ...(d.signal && { signal: d.signal }) });
    return out.claimed ? { state: "running", run_id: run.id } : refused(409, NOT_CLAIMED);
  } catch (e) {
    return refused(409, `the step browser failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
