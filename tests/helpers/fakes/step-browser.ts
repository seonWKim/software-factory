// StepBrowser fake (design 08-schedules-actions): records each open (its profile folder, and whether that folder was
// a new empty one) and each step it was handed with its value, in order, and answers a fixed PNG as the screenshot.
// `fail` makes the step with that number (from 1) fail with its reason, as a page without the control would.
import { readdirSync } from "node:fs";
import type { AutomationStep, StepBrowser, StepOutcome, StepSession } from "../../../src/interfaces/step-browser.js";

/** The fake's screenshot: the PNG signature, enough for a test to find it in a post. */
export const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class FakeStepBrowser implements StepBrowser {
  readonly opened: { profile_dir: string; empty: boolean }[] = [];
  readonly ran: { step: AutomationStep; value: string | null }[] = [];
  closed = 0;

  constructor(private readonly fail: ReadonlyMap<number, string> = new Map()) {}

  async open(o: { profile_dir: string }): Promise<StepSession> {
    this.opened.push({ profile_dir: o.profile_dir, empty: readdirSync(o.profile_dir).length === 0 });
    let url = "about:blank";
    return {
      step: async (step, value): Promise<StepOutcome> => {
        this.ran.push({ step, value });
        const reason = this.fail.get(this.ran.length);
        if (reason !== undefined) return { ok: false, reason };
        url = step.url;
        return { ok: true, url };
      },
      screenshot: async () => FAKE_PNG,
      close: async () => {
        this.closed++;
      },
    };
  }
}
