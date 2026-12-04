// StepBrowser fake (design 08-schedules-actions): records each run it was handed (the pending run's ID, its checked
// steps and their values), in order, and answers `claimed` (true unless the test says no source claims it).
import type { AutomationStep, StepBrowser } from "../../../src/interfaces/step-browser.js";

export interface FakeRun {
  run_id: string;
  steps: readonly AutomationStep[];
  values: readonly { step: number; value: string }[];
}

export class FakeStepBrowser implements StepBrowser {
  readonly runs: FakeRun[] = [];

  constructor(private readonly claimed = true) {}

  async run(r: FakeRun): Promise<{ claimed: boolean }> {
    this.runs.push({ run_id: r.run_id, steps: r.steps, values: r.values });
    return { claimed: this.claimed };
  }
}
