// The runner's per-run files on this host, a run's home and gate hook folder (design 08-cleanup, agent homes).
// A run's files go when the worker stores its final outcome; a sweep at worker start and each hour after removes
// those of runs the store shows finished and that did not change for RUN_FILES_GRACE_MS (a crash, a cancel by
// the controller, runs from before this change). A run id the store does not know (a coordinator cycle, a
// schedule's ask) loses its files once they did not change for UNKNOWN_RUN_FILES_GRACE_MS. A run that is queued
// or running keeps its files, whatever their age. Every removal is idempotent, so two workers on one host may sweep at once.

import { errorText } from "../shared/log.js";
import type { WorkerDeps } from "./support.js";
import type { Run, RunId, RunStatus } from "../shared/types.js";

type Deps = Pick<WorkerDeps, "runner" | "store" | "clock" | "log">;

/** How long a finished run's files stay unchanged before the sweep removes them. */
export const RUN_FILES_GRACE_MS = 3_600_000;
/** How long the files of a run id the store does not know stay unchanged before the sweep removes them. */
export const UNKNOWN_RUN_FILES_GRACE_MS = 24 * 3_600_000;
/** The sweep's period after the one at worker start. */
const SWEEP_MS = 3_600_000;
const FINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled"]);

/** Removes the files of `run` (as the store answered it) when it is final; a run that goes back to the queue keeps them. */
export async function removeEndedRunFiles(d: Deps, run: Run): Promise<void> {
  if (!FINAL.has(run.status) || !d.runner.removeRunFiles) return;
  await d.runner.removeRunFiles(run.id).catch((err: unknown) =>
    d.log.warn("run files removal failed", { run_id: run.id, error: errorText(err) }));
}

/** One sweep: removes the files of each finished run unchanged for the grace period, and each unknown run id unchanged for the longer one. Returns how many runs' files went. */
export async function sweepRunFiles(d: Deps): Promise<number> {
  if (!d.runner.listRunFiles || !d.runner.removeRunFiles) return 0;
  const now = d.clock.now().getTime();
  let removed = 0;
  for (const f of await d.runner.listRunFiles()) {
    if (f.changed_ms > now - RUN_FILES_GRACE_MS) continue;
    const run = await d.store.getRun(f.run_id as RunId);
    if (run ? !FINAL.has(run.status) : f.changed_ms > now - UNKNOWN_RUN_FILES_GRACE_MS) continue;
    await d.runner.removeRunFiles(f.run_id);
    removed++;
  }
  if (removed > 0) d.log.info("run files swept", { removed });
  return removed;
}

/** The sweep at once, then each SWEEP_MS until `stop` aborts. A runner that keeps no run files: nothing. */
export async function sweepRunFilesEvery(d: Deps, stop: AbortSignal): Promise<void> {
  if (!d.runner.listRunFiles) return;
  while (!stop.aborted) {
    await sweepRunFiles(d).catch((err: unknown) => d.log.warn("run files sweep failed", { error: errorText(err) }));
    await d.clock.sleep(SWEEP_MS, stop).catch(() => undefined);
  }
}
