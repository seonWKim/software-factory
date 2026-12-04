// A browser that plays back recorded steps (design 08-schedules-actions, docs/plugins/step-browser.md): the confirmed
// run of an accepted suggestion (src/core/automation-run.ts). Optional, no default: with none selected, Confirm stops
// with the reason and runs nothing. The run hands it a fresh throwaway profile folder: a plugin starts its browser on
// that folder only, never the owner's own browser profile, and keeps nothing after `close`.

import type { AutomationStep } from "../shared/step-browser.js";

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
