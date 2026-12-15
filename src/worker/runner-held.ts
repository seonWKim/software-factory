import type { Worker } from "./runner.js";
import { grantsFor } from "./runner-agent.js";
import { type RunCall, loadRunKinds } from "./run-kind.js";
import { type Adopted, type ExecutionEngine, LeaseLostError, RunDeadlineError, type RunRef, StepTimeoutError } from "./engine/index.js";
import { isModelRunKind } from "../shared/model-choice.js";
import { FORGE_AUTH, GITHUB_RATE_LIMIT, GITHUB_RATE_LIMITED, PREFLIGHT_ACCESS, preflightCheck, RATE_LIMITED, branchFor, wipBranchFor, NETWORK_UNAVAILABLE, failureClass, SETUP_MISSING } from "../shared/policy.js"; import { githubRateLimitReset } from "../core/forge-rate-limit.js"; import { CODE_VERSION_RESTART } from "../core/policy.js";
import { type Run, type RunOutcome, type RunUsage, usageTokens } from "../shared/types.js";
import { type ToolCallContext } from "../shared/tool-broker.js";
import { storePause, watchPause } from "./pause-watch.js"; import { removeEndedRunFiles } from "./run-files.js";
import { NO_USAGE, PAUSABLE_KINDS, RunFailure, RunPaused, type RunScratch, thrownFailure, requeueForCredential } from "./support.js";

/** The held-run step of Worker.executeHeld: everything between claim and release of one run. Worker keeps a one-line delegate. */
export async function executeHeld(w: Worker, run: Run, token: number, engine: ExecutionEngine, ref: RunRef, adopted: Adopted, lease: AbortController): Promise<void> {
  const log = { run_id: run.id, work_item_id: run.work_item_id, kind: run.kind, attempt: run.attempt, worker_id: w.d.id }, startedAt = w.d.clock.now().getTime();
  const hold = run.kind === "implement" ? (await w.d.store.listClaimDecisions(run.work_item_id)).find((d) => d.run_id === run.id && d.decision !== "held") : undefined, p = w.live.values().hold_policy; // a run past a cost hold names its decision and, timed_out, the limit (design 05-dependencies)
  w.d.log.info("run start", { ...log, hold_decision: hold?.decision, hold_limit_minutes: hold?.decision === "timed_out" && p.mode === "run_after_minutes" ? p.minutes : undefined });
  const stopHeartbeat = new AbortController();
  const heartbeat = w.heartbeat(run, engine, stopHeartbeat.signal);
  // `workers pause` reaches a running implement or review run within one tick_ms (design §5 Pause).
  const scratch: RunScratch = { pause: new AbortController(), paused_by: null, sessions: new Set(run.session_id ? [run.session_id] : []) };
  w.scratch.set(run, scratch);
  const stopWatch = new AbortController();
  const watch = PAUSABLE_KINDS.includes(run.kind) ? watchPause(w, run, scratch, stopWatch.signal) : Promise.resolve();

  // Every outcome carries what the run's agent calls used, failed or not (design §6 Measurement).
  // A resumed pause starts from what the run used before it (design §5 Pause), so token_cost misses nothing.
  const usage: RunUsage = { ...NO_USAGE, ...run.resume?.usage };
  w.meters.set(run, usage);
  let outcome: RunOutcome | null = null;
  let paused: RunPaused | null = null;
  try {
    if (adopted === "lost") throw new RunFailure("lease_lost", "lease lost before the engine held the run", true);
    if (adopted === "foreign_journal") throw new RunFailure(CODE_VERSION_RESTART, "the run was journaled by another code_version; its retry starts over", true);
    const item = await w.d.store.getWorkItem(run.work_item_id);
    if (!item) throw new RunFailure("work_item_missing", run.work_item_id);
    const ctx: ToolCallContext = { run_id: run.id, work_item_id: item.id, lease_token: token };
    // An implement run that stops or fails after its agent step keeps its commits on its wip branch: named too.
    await w.d.passports?.begin({
      run: run.id, lease_token: token, kind: run.kind, item: item.id, project: item.project, branch: branchFor(item, w.cfg.branch_prefix), grants: grantsFor(w.cfg.tool_grants, run.kind),
      ...(run.kind === "implement" ? { wip_branch: wipBranchFor(item, w.cfg.branch_prefix, run.id) } : {}),
    });
    // The guards allowed the run (its claim and its passport); the owner's hooks may still refuse it.
    await w.beforeRun(run, item);
    // One class for every agent step of the run, the merge-conflict steps of an implement run included; the judge's is strong whatever the tier (design 04-split-specs).
    const model = run.kind === "judge" ? "strong" : isModelRunKind(run.kind) ? await w.modelFor(run, run.kind, item) : null;
    // An update run has no agent, so the class it is handed is never used.
    // A step's timeout or the run's deadline aborts the run's signal too, so the step's work (the agent, checks)
    // stops; and a failed step settles only once its work has, so the run's folder never goes under a running agent.
    const stepStop = new AbortController();
    const signal = AbortSignal.any([lease.signal, stepStop.signal]);
    const step: RunCall["step"] = (id, fn) => {
      let work: Promise<unknown> = Promise.resolve();
      return engine
        .step(ref, id, (s) => {
          s.signal.addEventListener("abort", () => stepStop.abort(s.signal.reason), { once: true });
          const p = fn(s);
          work = p;
          return p;
        })
        .catch(async (err: unknown) => {
          await work.catch(() => undefined);
          throw stepFailure(err);
        });
    };
    // Graded by judges independent of the producing call (design §7); then recorded next to the run's usage, so cost
    // and failure rate can be compared per class. data.tokens: the full count, where readers from before usage existed look for it.
    const produced = await w.role({ run, item, ctx, signal, model: model ?? "cheap", step });
    const data = (await [...(await loadRunKinds()).values()].find((k) => k.grade)?.grade?.(w, run, item, model, produced, signal)) ?? produced;
    const withUsage = { ...data, tokens: usageTokens(usage), usage };
    outcome = { status: "succeeded", summary: `${run.kind} done`, data: model ? { ...withUsage, ...w.modelRecord(model) } : withUsage };
  } catch (err) {
    if (err instanceof RunPaused) paused = err;
    else {
      // A DNS or connect error from git, the sandbox or the forge becomes network_unavailable (design §5 Restarts).
      const failed = thrownFailure(err);
      outcome = { status: "failed", error_code: failed.code, detail: failed.detail.slice(0, 500), infra: failed.infra, ...failed.extra, usage };
    }
  } finally {
    w.d.passports?.end(run.id, token);
    w.meters.delete(run);
    w.scratch.delete(run); w.testSlots.end(run.id);
    stopHeartbeat.abort();
    stopWatch.abort();
    await heartbeat;
    await watch;
  }
  if (paused?.resume) paused.resume.usage = { ...usage };
  if (paused && (await storePause(w, run, token, paused, log))) return;
  // The run ended, whatever the outcome: its sessions go with its folder (design §5 Pause).
  await w.dropSessions(scratch);
  if (outcome === null) {
    // A pause the store refused (the lease was lost meanwhile): the run is no longer ours to complete.
    w.d.log.warn("lease lost before the pause was stored; nothing stored", log);
    return;
  }

  // G5: the outcome is stored and later rendered on the source by the controller.
  const scan = await w.d.scanner.scan("run_outcome", JSON.stringify(outcome));
  if (!scan.clean) {
    outcome = { status: "failed", error_code: "egress_blocked", detail: scan.findings.map((f) => f.rule).join(","), infra: false, usage };
  }
  if (outcome.status === "failed" && outcome.error_code === NETWORK_UNAVAILABLE) {
    await w.requeueForNetwork(run, token, outcome.detail, log);
    return;
  }
  // No model credential after the claim (design §5 Restarts, setup state): back in the queue, as for the network.
  if (outcome.status === "failed" && outcome.error_code === SETUP_MISSING && isModelRunKind(run.kind) && w.d.modelCredential) return requeueForCredential(w.d, run, token, log);
  if (outcome.status === "failed" && outcome.error_code === RATE_LIMITED) {
    // Paused before the outcome is stored, so no worker anywhere claims in between (design §5 Restarts).
    const resume = outcome.reset_at ?? w.after(w.cfg.retry_max_ms);
    outcome = { ...outcome, reset_at: resume };
    const pause = await w.d.store.pauseClaims(resume);
    if (pause.extended) {
      w.d.log.warn(`rate limited: all runs paused, work resumes at ${pause.resume_at}`, { ...log, resume_at: pause.resume_at });
    }
  }
  if (outcome.status === "failed" && outcome.error_code === GITHUB_RATE_LIMITED) {
    // The forge's rate limit (design §5 Restarts): implement, update and review claims and the forge poll wait for
    // the reset the broker's message carries, set before the outcome is stored. Not the model's rate_limit pause.
    const reset = outcome.reset_at ?? githubRateLimitReset(outcome.detail) ?? w.after(w.cfg.retry_max_ms);
    const pause = await w.d.store.pauseClaims(reset, GITHUB_RATE_LIMIT);
    outcome = { ...outcome, reset_at: pause.resume_at };
    if (pause.started) {
      w.d.log.warn(`forge rate limited: implement, update and review runs paused until ${pause.resume_at}`, { ...log, resume_at: pause.resume_at });
    }
  }
  if (outcome.status === "failed" && outcome.error_code === FORGE_AUTH) {
    // The forge refused the credentials: implement-type claims pause for every worker, also before the outcome
    // is stored (design §5 Restarts). A pause that was not in effect starts here: one log line, and the
    // controller posts one owner comment for it. Only the code goes in the line, never the forge's answer.
    // `started` comes from the store's conditional write, never a read before it, so two workers refused at the same moment cannot both start the pause.
    const pause = await w.d.store.pauseClaims(w.after(w.cfg.auth_pause_ms ?? w.cfg.retry_max_ms), "forge_auth");
    const started = pause.started === true;
    outcome = { ...outcome, reset_at: pause.resume_at, pause_started: started };
    if (started) {
      w.d.log.warn(`forge auth refused: implement and update runs paused until ${pause.resume_at}`, { ...log, resume_at: pause.resume_at });
    }
  }
  if (outcome.status === "failed" && outcome.error_code === PREFLIGHT_ACCESS) {
    // A push_access or pr_api check failed other than with a 401/403 (issue #216): the same pause as forge_auth,
    // in its own row, set before the outcome is stored. `started` from the store's conditional write: one log
    // line and one owner comment per pause. The line names the check only, never the forge's answer.
    const pause = await w.d.store.pauseClaims(w.after(w.cfg.auth_pause_ms ?? w.cfg.retry_max_ms), PREFLIGHT_ACCESS);
    const started = pause.started === true;
    outcome = { ...outcome, reset_at: pause.resume_at, pause_started: started };
    if (started) {
      const check = preflightCheck(outcome.detail);
      w.d.log.warn(`preflight access failed${check ? ` (${check})` : ""}: implement and update runs paused until ${pause.resume_at}`, {
        ...log, resume_at: pause.resume_at,
      });
    }
  }
  const done = await w.d.store.completeRun(run.id, token, outcome);
  // Codes and numbers only, never the outcome's detail text: a failed attempt reads from the log alone.
  const result = {
    error_code: outcome.status === "failed" ? outcome.error_code : null,
    // failureClass reads a succeeded run as "task", so a succeeded run gets null here.
    failure: outcome.status === "failed" ? failureClass(outcome) : null,
    tokens: usageTokens(usage),
    duration_ms: w.d.clock.now().getTime() - startedAt,
  };
  if (!done.ok) w.d.log.warn("lease lost before completion; outcome dropped", { ...log, ...result });
  else w.d.log.info("run done", { ...log, status: outcome.status, ...result });
  if (done.ok) await removeEndedRunFiles(w.d, done.run); // its home and hook folder, once the stored run is final
}

/** The engine's errors as run failures: a lost lease and a step timeout are infra; a passed deadline is not. */
function stepFailure(err: unknown): unknown {
  if (err instanceof LeaseLostError) return new RunFailure("lease_lost", err.message, true);
  if (err instanceof StepTimeoutError) return new RunFailure(err.code, err.message, true);
  if (err instanceof RunDeadlineError) return new RunFailure(err.code, err.message, false);
  return err;
}
