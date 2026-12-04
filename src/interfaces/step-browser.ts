// A browser that plays back recorded steps (design 08-schedules-actions, docs/plugins/step-browser.md): the confirmed
// run of an accepted suggestion (src/core/automation-run.ts). Optional, no default: with none selected, Confirm stops
// with the reason and runs nothing. Core launches no browser: Confirm checks every step first, queues the run as one
// pending run, then hands the plugin that run's ID, the checked steps and their values through `run`; the steps run in
// the owner's own Chrome (the owner's answer, 2026-12-04). Also the shapes the run, the routines unit and the
// automation capability share: a recorded step, and a post to the owner's chat.

/** A recorded step's action, as the store's FlowAction (src/interfaces/factory-store.ts) names it. */
export type StepAction = "click" | "input" | "submit" | "select";

/**
 * One recorded step, in the order it was recorded: what the owner's browser recorded on an opted-in host
 * (controller_flow_steps, design 08-activity). It never holds typed text, so an input or select needs a value the
 * owner gives when asked.
 */
export interface AutomationStep {
  action: StepAction;
  role: string;
  name: string;
  url: string;
}

export interface StepBrowser {
  /**
   * Hands pending run `run_id` (already queued, see PendingRunStore) to the browser with its checked `steps`, in
   * order, and `values`, the owner's values by step number (from 1): `claimed` true when a source claimed the run.
   */
  run(r: { run_id: string; steps: readonly AutomationStep[]; values: readonly { step: number; value: string }[]; signal?: AbortSignal }): Promise<{ claimed: boolean }>;
}

/** A chat button: the capability it calls and its input (headless first: the dashboard, chat and CLI call the same). */
export interface AutomationButton {
  label: string;
  capability: string;
  input: Record<string, unknown>;
}

/** One post to the owner's chat, stored once per `key`; `screenshot`: a PNG of the end page, base64. */
export interface AutomationPost {
  key: string;
  text: string;
  buttons: readonly AutomationButton[];
  screenshot?: { mime: "image/png"; base64: string };
}

/** The owner's chat as the automation posts to it: `created` false when `key` was posted already; throws while down. */
export interface AutomationChat {
  post(p: AutomationPost): Promise<{ created: boolean }>;
}
