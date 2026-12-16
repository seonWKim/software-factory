import type { Worker } from "./runner.js";
import { storeSql, storeSqlOrNull } from "../impl/store/sql/store-sql.js";
import { PACK_TOOL_REFUSED, type PackRefusal as PackGrantRefusal, checkPackGrants, packRefusalMessage } from "../packs/pack-grants.js";
import { STALL_DEFAULTS, grantsFor, readOnlyOverlaps, readOnlyRunFields, runContexts } from "../core/config.js";
/** The legacy-folder helpers the other runner-* files use, imported once here (design 04 dependency-direction ratchet). */
export { grantsFor, readOnlyOverlaps, storeSql, storeSqlOrNull };
export type { PackGrantRefusal };
import { contextsSentence } from "./runs/run-contexts.js";
import { RATE_LIMITED, NETWORK_UNAVAILABLE } from "../shared/policy.js";
import { type Run, type Timestamp, type WorkItem } from "../shared/types.js";
import { type AgentRunResult, type AgentRunSpec, type PackCheckPoint, type PackGate, type PackRefusal, PROVIDER_SETUP, SESSION_ROLES, STOP_CHECK_TIMED_OUT, TOOLS_NOT_EXPOSED, toolsNotExposedMessage } from "../shared/agent-runner.js"; import { runFailureDetail } from "./run-failure.js"; import { stopCheckResults } from "./stop-check-results.js";
import { type SandboxHandle } from "../shared/sandbox.js";
import { wrapperSeedFields } from "./toolchain-seeds.js";
import { LiveTranscript } from "./live-transcript.js";
import { stepProgress } from "./runner-git.js";
import { outputRecorder, RunFailure, RunPaused, addUsage, tail } from "./support.js";

/** The agent step and the pack checks around it, moved out of Worker; Worker keeps one-line delegates. */
export async function agent(w: Worker,
  run: Run,
  item: WorkItem,
  handle: SandboxHandle,
  signal: AbortSignal,
  role: Pick<AgentRunSpec, "prompt" | "model_class" | "output_schema"> &
    Partial<Pick<AgentRunSpec, "writable_paths" | "env_allowlist" | "role" | "gate_hooks" | "images" | "on_context">>,
  /** Second agent step in one run (the conflict resolution): its own transcript, `<run>.<step>.json`. */
  step?: string,
  /**
   * `pausable`: `workers pause` may stop this step (design §5 Pause); then RunPaused is thrown instead of a
   * failure. `resume`: the stored session this step continues (`--resume`); null starts a new one.
   */
  opts: { pausable?: boolean; resume?: string | null } = {},
): Promise<AgentRunResult> {
  const s = w.scratch.get(run);
  const pause = opts.pausable ? s?.pause.signal : undefined;
  if (pause?.aborted) throw new RunPaused(s!.paused_by ?? "unknown", null, null);
  // Implement, review and resolve steps keep a session (removed when the run ends); triage keeps none.
  const session = SESSION_ROLES.includes(role.role ?? run.kind)
    ? { id: opts.resume ?? globalThis.crypto.randomUUID(), resume: Boolean(opts.resume) }
    : null;
  // The run kind's broker tools and pack MCP servers from `tool_grants`; a refused pack entry fails the run before its agent (design 11-packs).
  const { broker: tool_grants, mcp_servers, refused: packRefused } = await checkPackGrants(storeSql(w.d.store), grantsFor(w.cfg.tool_grants, run.kind), w.cfg.packs_auto_approve_read_only === true, w.d.runner.runs_mcp_servers === true);
  const refused = [...packRefused, ...((await w.plugins.imported_mcp_refusals?.(mcp_servers)) ?? [])]; // imported MCP servers never start for a run (design 11-plugin-import, owner answer 1)
  if (refused.length > 0) throw new RunFailure(PACK_TOOL_REFUSED, packRefusalMessage(refused));
  if (tool_grants.length > 0 && !w.d.runner.exposes_tools) {
    throw new RunFailure(TOOLS_NOT_EXPOSED, toolsNotExposedMessage(tool_grants));
  }
  await w.warmOnce(run, handle, signal);
  if (session) s?.sessions.add(session.id);
  if (s) s.step_session = session?.id ?? null;
  // The system prompt and tools are the role's (src/worker/roles/<role>.role.ts), never the run kind's own choice; triage and implement add the contexts they mount (05-sandbox.md).
  const contexts = runContexts(role.role ?? run.kind, w.cfg, w.live.values().contexts, w.live.values().contexts_enabled, (c, denied) => w.d.log.warn("context not mounted: it overlaps a denied path", { run_id: run.id, context: c.name, path: c.path, denied })), declared = await w.roleSpec(role.role ?? run.kind).then((r) => ({ ...r, system_prompt: r.system_prompt + contextsSentence(contexts) }));
  await packChecks(w, "before_agent", run, item, handle, signal);
  const on_tool_call = role.gate_hooks && packGate(w, "on_tool_call", run, item, handle);
  const liveBefore = await w.liveUntracked(handle), seeds = await wrapperSeedFields(w.cfg, w.d, handle, w.slotEnv()); // the seeds before the watchers start, so a failed seed leaves none running
  const live = new LiveTranscript(w.d, { item: item.id, run: run.id, step }), progress = stepProgress(w, run, handle, signal, outputRecorder(w.d, run, w.cfg.stall_ms ?? STALL_DEFAULTS.stall_ms)); // the output so far, while the step runs; its last output and progress (design 05-restarts)
  const result = await w.d.runner.run({
    run_id: run.id, work_item_id: item.id, role: run.kind,
    sandbox: handle,
    tool_grants,
    mcp_servers,
    lease_token: run.lease!.token,
    deny_paths: w.cfg.deny_paths,
    writable_paths: [],
    timeout_ms: w.cfg.run_timeout_ms, stop_check_ms: w.live.values().agent_stop_check_ms, // the live Stop check limit, per run (design §4)
    stall_ms: w.cfg.stall_ms ?? STALL_DEFAULTS.stall_ms,
    first_output_ms: w.cfg.first_output_ms ?? STALL_DEFAULTS.first_output_ms,
    signal: AbortSignal.any([signal, live.stop.signal, ...(pause ? [pause] : [])]),
    live: live.push,
    on_output: progress.on_output,
    ...declared,
    ...role,
    ...(role.gate_hooks ? { gate_hooks: { ...role.gate_hooks, ...(on_tool_call ? { on_tool_call } : {}), results: stopCheckResults(w.d.store, run) }, test_slot: w.testSlots.slot(run).forRound("stop") } : {}), // the Stop check's full test runs under the slot; its finished results are stored per head
    env_allowlist: { ...role.env_allowlist, ...w.slotEnv() },
    ...readOnlyRunFields(w.cfg, contexts.map((c) => c.path)), ...seeds, // design 05-sandbox.md: read-only fields, wrapper seeds
    ...(session ? { session } : {}),
  }).finally(() => { live.close(); progress.stop(); });
  // Counted before anything below can fail the run, so a failed run keeps what this call used.
  const meter = w.meters.get(run);
  if (meter) addUsage(meter, result.usage);
  await w.reportLiveCheckout(run, handle, liveBefore, step);
  // One line per time a gate hook sent the agent back (design §4, issue #302); the worker's gates still decide.
  if (s) s.stop_blocks = (s.stop_blocks ?? 0) + (result.gate_blocks ?? []).filter((b) => b.hook === "stop").length;
  for (const b of result.gate_blocks ?? []) w.d.log.info("gate hook sent the agent back", { run_id: run.id, step: step ?? "", hook: b.hook, check: b.check.slice(0, 200), attempt: b.attempt });
  // The test selection each Stop check made (design §4), as the check before push logs its own: counted nowhere.
  for (const line of result.stop_selections ?? []) w.d.log.info(line, { run_id: run.id, step: step ?? "" });

  // G5 before the transcript is stored anywhere; a fail rule (also one a partial write found) fails the run with egress_blocked.
  await live.finish(result.transcript);

  // A fallback chain (design 2026-11-07): one line per member that gave the run to the next. The reason is a member's error text, scanned like any other before it reaches a log.
  for (const f of result.fallbacks ?? []) {
    const clean = (await w.d.scanner.scan("log", f.reason)).clean;
    w.d.log.warn("runner fallback", { run_id: run.id, step: step ?? "", from: f.from, to: f.to, reason: clean ? f.reason.slice(0, 300) : "[withheld]" });
  }

  if (result.status === "aborted") {
    // The lease wins over a pause that came at the same moment: the run is no longer ours to pause.
    if (pause?.aborted && !signal.aborted) throw new RunPaused(s!.paused_by ?? "unknown", session?.id ?? null, result.last_note ?? null, result.output ?? null);
    throw new RunFailure("lease_lost", "run aborted", true);
  }
  if (result.status === "rate_limited") {
    const reset = result.reset_at && !Number.isNaN(Date.parse(result.reset_at)) ? (new Date(result.reset_at).toISOString() as Timestamp) : null;
    throw new RunFailure(RATE_LIMITED, result.error ?? "usage or rate limit", false, { reset_at: reset, output_tail: tail(result.transcript) });
  }
  if (result.status === "failed" && result.code === PROVIDER_SETUP) {
    // The provider's quota, key or model needs a person (design §5 Restarts). Its message can echo part of the
    // key: a message the scan flags is dropped, with the output tail that holds it, and the code is kept.
    const said = result.error ?? "";
    const clean = said === "" || (await w.d.scanner.scan("run_outcome", said)).clean;
    throw new RunFailure(PROVIDER_SETUP, clean ? said : "the provider's message is withheld: the egress scan flagged it", false,
      clean ? { output_tail: tail(result.transcript) } : {});
  }
  // A run refused before its agent started: a model request that could not reach its host (`network_unavailable`, the network pause, retried), or `extra_deny_paths` set with no OS sandbox (`os_sandbox_required`, core/extra-deny-paths.ts, design 05-sandbox.md; spelled here as worker/ adds no core/ import; not retried).
  const notStarted = [NETWORK_UNAVAILABLE, "os_sandbox_required"].find((code) => result.status === "failed" && result.error?.startsWith(`${code}: `));
  if (notStarted) throw new RunFailure(notStarted, result.error!.slice(notStarted.length + 2), notStarted === NETWORK_UNAVAILABLE);
  if (result.status !== "completed") { // `stalled` → `agent_stalled` (failureClass, design §5 Restarts); a Stop check past its limit is infra, retried with backoff (04-pre-push-gates); tail scanned on its own, null when flagged.
    const out = tail(result.transcript), clean = out === "" || (await w.d.scanner.scan("run_outcome", out)).clean, stopTimedOut = result.error?.startsWith(`${STOP_CHECK_TIMED_OUT}: `) === true;
    throw new RunFailure(stopTimedOut ? STOP_CHECK_TIMED_OUT : `agent_${result.status}`, await runFailureDetail(result, w.d.store), result.status === "timed_out" || stopTimedOut, { output_tail: clean ? out : null } as RunFailure["extra"]);
  }
  await packChecks(w, "after_agent", run, item, handle, signal);
  return result;
}

/** An implement step's pack checks at `point` (design §4, issue #494), on its sandbox with the tool env; null: none, or another run kind. */
export function packGate(w: Worker, point: PackCheckPoint, run: Run, item: WorkItem, handle: SandboxHandle): PackGate | null {
  const ctx = { subject: run.id, project_id: item.project, sandbox: handle, env: { ...w.d.toolEnv, ...w.slotEnv() } };
  return run.kind === "implement" ? (w.plugins.pack_checks?.at(point, ctx) ?? null) : null;
}

/** Runs them; a refusal fails the run, naming the check. With `fix` (before_finish), each refusal first sends the agent back, up to the check's retries. */
export async function packChecks(w: Worker, point: PackCheckPoint, run: Run, item: WorkItem, handle: SandboxHandle, signal: AbortSignal, fix?: (r: PackRefusal) => Promise<void>): Promise<boolean> {
  let sent = false;
  const gate = packGate(w, point, run, item, handle);
  const r = await (fix ? gate?.untilPassed((x) => ((sent = true), fix(x)), signal) : gate?.run([], signal));
  if (r) throw new RunFailure(HOOK_REFUSED, `pack check ${r.check} refused at ${point}: ${r.reason}`.slice(0, 500), false);
  return sent;
}

/** A run an enabled `before_run` hook or a pack check refused (a veto, a timeout or an error): a task failure, not retried as infra. */
export const HOOK_REFUSED = "hook_refused";
