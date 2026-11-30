// The restart run (design 04-gate-commands, restart): runs `repo.restart_command` in the repo's base checkout
// (`repo.path`), on the host and outside any sandbox (WorkerDeps.host_exec), so the owner's command stops and starts
// their app on the merged code. No agent, no run folder, no shell: the argv as configured, with the worker's tool env
// (no credential, no slot env) and under `run_timeout_ms`. A command that exits non-zero, times out or cannot start
// is a result (`failed`, `not_started`), not a run failure: the controller posts it in the item's thread (core
// restartReply says how it ended) and changes no item state. The output tail passes the egress scan here; a flagged
// tail is withheld whole. With `repo.health_command`, a restart that exited 0 is checked: the health argv runs in the
// same folder with the same env, every HEALTH_RETRY_MS on the injected clock until it exits 0 or `run_timeout_ms` ends;
// a check that never passes makes the restart `failed`, with the check's last output tail, scanned the same way.

import { RunFailure, tail } from "../../support.js";
import type { Worker } from "../../runner.js";
import { DEFAULT_TIMEOUTS, type RunCall, defineRunKind } from "../../run-kind.js";

/** The longest reason kept for a command that could not start. */
const START_ERROR_CHARS = 300;
type HostExec = NonNullable<Worker["d"]["host_exec"]>;
/** The wait between two health checks (owner answer: 5 s). */
const HEALTH_RETRY_MS = 5_000;

/** Its output tail, passed through the egress scan: a flagged tail is withheld whole. */
async function scannedTail(w: Worker, out: string): Promise<{ output_tail: string | null; output_withheld?: true }> {
  const text = tail(out);
  const clean = text === "" || (await w.d.scanner.scan("run_outcome", text)).clean;
  return clean ? { output_tail: text } : { output_tail: null, output_withheld: true };
}

/** `repo.health_command` until it exits 0 or `run_timeout_ms` ends, every HEALTH_RETRY_MS; its last attempt's result. */
async function healthCheck(w: Worker, c: RunCall, command: string[], exec: HostExec): Promise<Record<string, unknown>> {
  const deadline = w.d.clock.now().getTime() + w.cfg.run_timeout_ms;
  for (let attempts = 1; ; attempts++) {
    const left = Math.max(1, Math.min(w.cfg.run_timeout_ms, deadline - w.d.clock.now().getTime()));
    let r: Awaited<ReturnType<HostExec>> | null = null, out: string;
    try {
      r = await exec(command, { cwd: w.cfg.repo.path, env: { ...w.d.toolEnv }, timeout_ms: left, signal: c.signal });
      out = `${r.stdout}${r.stderr}`;
    } catch (err) {
      out = `could not start: ${(err instanceof Error ? err.message : "unknown").slice(0, START_ERROR_CHARS)}`;
    }
    if (c.signal.aborted && !r?.timed_out) throw new RunFailure("lease_lost", "run aborted", true);
    const passed = r !== null && r.exit_code === 0 && !r.timed_out;
    if (passed || w.d.clock.now().getTime() + HEALTH_RETRY_MS >= deadline) {
      return {
        result: passed ? "passed" : "failed", command, attempts, exit_code: r?.exit_code ?? null, signal: r?.signal ?? null,
        timed_out: r?.timed_out === true, ...(await scannedTail(w, out)),
      };
    }
    try {
      await w.d.clock.sleep(HEALTH_RETRY_MS, c.signal);
    } catch {
      throw new RunFailure("lease_lost", "run aborted", true);
    }
  }
}

async function restart(w: Worker, c: RunCall): Promise<Record<string, unknown>> {
  const command = w.cfg.repo.restart_command;
  // Removed from the config after the request was queued: nothing runs.
  if (command === undefined) return { result: "not_set", command: null };
  const exec = w.d.host_exec;
  if (!exec) throw new RunFailure("no_host_exec", "this worker cannot run a command on the host");
  const restarted = await c.step("run-restart-command", async () => {
    let r;
    try {
      r = await exec(command, { cwd: w.cfg.repo.path, env: { ...w.d.toolEnv }, timeout_ms: w.cfg.run_timeout_ms, signal: c.signal });
    } catch (err) {
      return { result: "not_started", command, start_error: (err instanceof Error ? err.message : "unknown").slice(0, START_ERROR_CHARS) };
    }
    if (c.signal.aborted && !r.timed_out) throw new RunFailure("lease_lost", "run aborted", true);
    return {
      result: r.exit_code === 0 && !r.timed_out ? "ok" : "failed", command, exit_code: r.exit_code, signal: r.signal, timed_out: r.timed_out,
      ...(await scannedTail(w, `${r.stdout}${r.stderr}`)),
    };
  });
  const health_command = w.cfg.repo.health_command;
  if (restarted.result !== "ok" || health_command === undefined) return restarted;
  const health = await c.step("run-health-check", () => healthCheck(w, c, health_command, exec));
  return { ...restarted, result: health.result === "passed" ? "ok" : "failed", health };
}

export default defineRunKind({
  name: "restart",
  folder: false,
  timeouts: DEFAULT_TIMEOUTS,
  execute: restart,
});
