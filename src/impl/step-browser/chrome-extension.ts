// The chrome_extension StepBrowser (design 08-schedules-actions, docs/plugins/step-browser.md): the steps run in the
// owner's own Chrome, played back by the paired extension (the owner's answer, 2026-12-04), which claims the pending
// run Confirm queued through the pending-run routes. This side launches nothing: it polls that run in the store on the
// injected Clock for up to 30 seconds. A run a source claimed answers claimed true. A run still pending when the wait
// runs out is finished failed (PENDING_RUN_EXPIRED) with one conditional update, and its result is posted once to the
// owner's chat under `automation:<held write id>:result`. A run that already ended unclaimed posts nothing new, so a
// second call changes nothing; an aborted wait stops at once, posting nothing and changing no run.

import { PENDING_RUN_CLAIM_MS, PENDING_RUN_EXPIRED, type PendingRun, type PendingRunStore } from "../../interfaces/factory-store.js";
import type { StepBrowser } from "../../interfaces/step-browser.js";
import type { Contexts } from "../../plugin-api.js";

/** How often the wait reads the pending run back. */
export const CLAIM_POLL_MS = 1_000;

/** What the plugin reads from its context: the pending run, the injected clock it waits on, and the owner's chat. */
export type ChromeExtensionDeps = Pick<Contexts["step_browser"], "clock" | "chat"> & { store: Pick<PendingRunStore, "getPendingRun" | "failPendingRun"> };

/** The result post of a run nothing claimed: keyed on its held write, with the reason and no buttons. */
export const resultPost = (run: Pick<PendingRun, "held_id">, reason: string) => ({
  key: `automation:${run.held_id}:result`,
  text: `Automation ${run.held_id} did not run: ${reason}. Nothing was typed or clicked.`,
  buttons: [],
});

export class ChromeExtensionStepBrowser implements StepBrowser {
  constructor(private readonly d: ChromeExtensionDeps) {}

  async run(r: { run_id: string; signal?: AbortSignal }): Promise<{ claimed: boolean }> {
    const until = this.d.clock.now().getTime() + PENDING_RUN_CLAIM_MS;
    let waited = false;
    for (;;) {
      r.signal?.throwIfAborted();
      const run = await this.d.store.getPendingRun(r.run_id);
      if (!run) return { claimed: false };
      if (run.claimed_by !== null) return { claimed: true };
      if (run.status !== "pending") {
        // Ended unclaimed: by a claim pass while this call waited (post its result, keyed, once), else before it began.
        if (waited) await this.post(run);
        return { claimed: false };
      }
      const left = until - this.d.clock.now().getTime();
      if (left <= 0) {
        r.signal?.throwIfAborted();
        if (await this.d.store.failPendingRun({ id: run.id, reason: PENDING_RUN_EXPIRED })) {
          await this.post(run);
          return { claimed: false };
        }
        continue; // claimed or ended meanwhile: read it again
      }
      await this.d.clock.sleep(Math.min(CLAIM_POLL_MS, left), r.signal);
      waited = true;
    }
  }

  /** Posts the run's result; a chat that is down (no owner chat channel yet) loses it, and the run stays failed. */
  private async post(run: PendingRun): Promise<void> {
    await this.d.chat.post(resultPost(run, run.reason ?? PENDING_RUN_EXPIRED)).catch(() => undefined);
  }
}
