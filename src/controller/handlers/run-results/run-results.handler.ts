// A run's end comes to the controller on runs.results (RFC 0015 §5.5): RunCompleted or RunFailed names the run, and
// the run-results unit applies it at once instead of on its next sweep. The unit reads the run again and skips one
// that is unknown or already acknowledged, so a redelivered or repeated message changes nothing.

import type { Envelope } from "../../../shared/envelope.js";
import { defineHandler } from "../../../shared/handler.js";
import { RUN_COMPLETED, RUN_FAILED } from "../../../worker/index.js";
import type { ControllerContext } from "../../index.js";

export default defineHandler<Envelope, ControllerContext>({
  name: "run-results",
  accepts: [RUN_COMPLETED, RUN_FAILED],
  async handle(m, ctx) {
    const run_id = m.payload.run_id;
    if (typeof run_id === "string" && run_id !== "") await ctx.decisions.runFinished(run_id);
  },
});
