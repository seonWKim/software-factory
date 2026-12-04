// A browser that plays back recorded steps (design 08-schedules-actions, docs/plugins/step-browser.md): the confirmed
// run of an accepted suggestion (src/core/automation-run.ts). Optional, no default: with none selected, Confirm stops
// with the reason and runs nothing. The run hands it a fresh throwaway profile folder: a plugin starts its browser on
// that folder only, never the owner's own browser profile, and keeps nothing after `close`. Also the shapes the run,
// the routines unit and the automation capability share: a recorded step, and a post to the owner's chat.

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

/** What one step did: the page's URL after it, or why it could not be done. */
export type StepOutcome = { ok: true; url: string } | { ok: false; reason: string };

/** One open browser on one throwaway profile. */
export interface StepSession {
  /** Does `step` (opening its page first when the browser is elsewhere); `value` is typed or chosen for an input or a select. */
  step(step: AutomationStep, value: string | null): Promise<StepOutcome>;
  /** A PNG of the page the browser shows now. */
  screenshot(): Promise<Uint8Array>;
  /** Ends the browser; safe to call twice. */
  close(): Promise<void>;
}

export interface StepBrowser {
  /** Starts a browser on `profile_dir`, a new empty folder the run made and removes after. */
  open(o: { profile_dir: string; signal?: AbortSignal }): Promise<StepSession>;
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
