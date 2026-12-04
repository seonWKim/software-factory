// The owner's answer to an accepted suggestion's confirm card (design 08-schedules-actions, phase 1 of
// local-task-tk_e51d0a15), which automation.run (src/api/capabilities/automation.ts) calls: confirm, save_task,
// save_schedule or cancel on the held write (`automation run`, controller_held_writes) that stores the recorded steps.
// Nothing runs before Confirm. Each answer claims the held write with one conditional update, so it runs once whoever
// asks twice: Cancel refuses it, Save as task, Save as schedule and Confirm confirm it; a save the store refuses moves
// it back to refused. Confirm runs exactly the stored steps, in order, in a step
// browser on a new throwaway profile folder (never the owner's browser profile), each through BrowseSteps (the browse
// guards and the egress scanner); a refused or failed step stops the run there. The result, done or stopped at step N
// with the reason, posts once to the owner's chat with the end page's screenshot.

import type { EgressScanner } from "../interfaces/egress-scanner.js";
import type { HeldWriteAnswers } from "../interfaces/factory-store.js";
import type { AutomationChat, AutomationStep, StepBrowser, StepSession } from "../interfaces/step-browser.js";
import { asksSecret, browseStep, needsValue } from "./tools/browse-steps.js";

/** Why Confirm runs nothing with no step browser selected. */
export const NO_STEP_BROWSER = "no step browser is selected (plugins.step_browser), so nothing ran";

/** The answers a confirm card offers; automation.run's input schema lists them. */
export type AutomationAnswer = "confirm" | "save_task" | "save_schedule" | "cancel";

/** A throwaway browser profile: a new empty folder, removed after the run. */
export interface ThrowawayProfile {
  dir: string;
  remove(): Promise<void>;
}

export interface AutomationDeps {
  store: HeldWriteAnswers;
  scanner: EgressScanner;
  chat: AutomationChat;
  /** The selected step browser, built on Confirm only; null when none is selected. */
  browser(): Promise<StepBrowser | null>;
  /** Makes a new throwaway profile folder for one run. */
  profile(): Promise<ThrowawayProfile>;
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
  | { state: "done"; ran: number; posted: boolean }
  | { state: "stopped"; step: number; reason: string; ran: number; posted: boolean };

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
  const values = new Map((i.values ?? []).map((v) => [v.step, v.value]));
  const missing = steps.flatMap((s, n) => (needsValue(s) && !asksSecret(s) && !values.has(n + 1) ? [n + 1] : []));
  if (missing.length > 0) {
    const text = [`Automation ${held.id} needs a value before it runs; nothing was typed.`, ...missing.map((n) => `Step ${n}: ${steps[n - 1]!.action} ${steps[n - 1]!.role} "${steps[n - 1]!.name}" on ${steps[n - 1]!.url}`), "Answer Confirm with a value for each."].join("\n");
    const posted = (await d.scanner.scan("comment", text)).clean && (await post(d, { key: `automation:${held.id}:ask:${missing.join(",")}`, text, buttons: [] }));
    return { state: "needs_values", steps: missing, posted };
  }
  if (!(await d.store.answerHeldWrite({ id: held.id, from: "pending", to: "confirmed" }))) return refused(409, "This automation was already answered.");
  return run(d, held.id, steps, values, browser);
}

/** Runs `steps` in a new throwaway profile, then posts the result once. */
async function run(d: AutomationDeps, id: string, steps: readonly AutomationStep[], values: ReadonlyMap<number, string>, browser: StepBrowser): Promise<AutomationResult> {
  const profile = await d.profile();
  let session: StepSession | null = null, ran = 0, stop: { step: number; reason: string } | null = null, shot: Uint8Array | null = null;
  try {
    session = await browser.open({ profile_dir: profile.dir, ...(d.signal && { signal: d.signal }) });
    for (const [n, step] of steps.entries()) {
      const out = await browseStep(session, d.scanner, step, values.get(n + 1) ?? null);
      if (!out.ok) {
        stop = { step: n + 1, reason: out.reason };
        break;
      }
      ran++;
    }
    shot = await session.screenshot().catch(() => null);
  } catch (e) {
    stop ??= { step: ran + 1, reason: `the step browser failed: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    await session?.close().catch(() => undefined);
    await profile.remove().catch(() => undefined);
  }
  const said = stop ? `Automation ${id} stopped at step ${stop.step} of ${steps.length}: ${stop.reason}. Steps before it ran.` : `Automation ${id} is done: all ${steps.length} steps ran.`;
  const text = (await d.scanner.scan("comment", said)).clean ? said : `Automation ${id} ${stop ? `stopped at step ${stop.step}` : "is done"}; the egress scanner withheld the details.`;
  const screenshot = shot ? { screenshot: { mime: "image/png" as const, base64: Buffer.from(shot).toString("base64") } } : {};
  const posted = await post(d, { key: `automation:${id}:result`, text, buttons: [], ...screenshot });
  return stop ? { state: "stopped", ...stop, ran, posted } : { state: "done", ran, posted };
}
