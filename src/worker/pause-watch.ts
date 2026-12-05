import type { RunPaused, RunScratch } from "./support.js";
import type { Worker } from "./runner.js";

/** The run a worker executes (the worker's own type, so this file imports no legacy core module). */
type Run = Parameters<Worker["execute"]>[0];

/** The paused_by of a run a draining child handed over to the new child (design 05-restart-pauses, 2026-12-05). */
export const HANDOVER_PAUSED_BY = "system:drain";

/**
 * Every tick_ms while an implement or review run executes: is this worker paused (its own row or the all-flag)?
 * Then the run's agent is stopped through the pause signal. A drain of the process (`w.handOver`) stops it at once,
 * without waiting for the tick, and hands the run over (design 05-restart-pauses, 2026-12-05). Only an agent step
 * listens to the pause signal; the steps after the agent (sync, gates, push) finish as usual and the worker stops
 * claiming afterwards. A failed read is retried on the next tick.
 */
export async function watchPause(w: Worker, run: Run, s: RunScratch, stop: AbortSignal): Promise<void> {
  const done = new AbortController();
  const pause = (by: string) => {
    if (done.signal.aborted) return;
    s.paused_by = by;
    s.pause.abort(new Error("paused"));
    done.abort();
  };
  const drained = () => pause(HANDOVER_PAUSED_BY);
  if (w.handOver?.aborted) drained();
  else w.handOver?.addEventListener("abort", drained, { once: true });
  try {
    await w.every("pause-watch", w.cfg.tick_ms, AbortSignal.any([stop, done.signal]), async (t) => {
      // The first tick is the run's start: the first look comes one tick_ms later.
      if (!t.due) return;
      await w.checkWake(Date.parse(t.due), Date.parse(t.now), run);
      const p = await w.d.store.workerPause(w.d.id).catch(() => null);
      if (p) pause(p.paused_by);
    });
  } finally {
    w.handOver?.removeEventListener("abort", drained);
  }
}

/**
 * Back to `queued` with paused_at (design §5 Pause): no outcome, nothing for the controller, the folder and
 * sessions kept for the resume. One log line per pause; a drain's hand-over says so. False when the store refused
 * (lease lost): the folder is removed then, and the caller drops the sessions as for any ended run.
 */
export async function storePause(w: Worker, run: Run, token: number, p: RunPaused, log: Record<string, unknown>): Promise<boolean> {
  const resume = p.resume;
  const r = resume
    ? await w.d.store.pauseRun(run.id, token, { paused_by: p.by, session_id: p.session_id, resume })
    : { ok: false as const, reason: "lease_lost" as const };
  if (r.ok) {
    const line = p.by === HANDOVER_PAUSED_BY ? "run handed over on drain: the new child resumes it" : "run paused";
    w.d.log.info(line, { ...log, paused_by: p.by, session: p.session_id !== null, wip: resume?.head ?? null });
    return true;
  }
  if (p.handle) await w.d.sandbox.destroy(p.handle).catch(() => undefined);
  return false;
}
