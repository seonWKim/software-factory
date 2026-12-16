// The gate hooks of the Claude Code runner (design §4 Pre-push gates, issue #302). For the implement run's main
// and fix steps the runner writes a per-run hook folder into its harness config dir (outside the workdir): the
// hook script, the spec file it reads and the block record. Claude Code runs the script on PreToolUse (Edit,
// Write) and on Stop; the script forwards the event over a local socket to this module in the runner's process,
// which answers with the worker's own rules (isCovered, runCommits, diffGates' size gate, runChecks) and the
// egress scanner. Advisory only: a hook that crashes, times out or cannot reach the host allows, and the worker's
// gates still decide. A Stop check that runs out its own limit (the spec's stop_check_ms) also allows, and the runner then fails
// the run with `stop_check_timed_out`. With `selection` the Stop check narrows the test command as the check before
// push does (selectedChecks), but never to the whole command, and its selection lines go back on the result. With `results`
// a finished check of the list is stored per head commit, and a later stop on that clean head reuses it without a run.
// The on_tool_call pack checks (issue #494) are the exception: they fail closed, so with any
// enabled a PreToolUse that cannot get an answer refuses the edit. No secret value is written to the folder.
// This file holds the run's lifecycle (folder, socket, settings); the script text is in gate-hooks-script.ts, the
// answers in gate-hooks-answer.ts and the time limits in gate-hooks-deadline.ts.

import { mkdir, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { AgentRunSpec, GateBlock, GateHooks } from "../../shared/agent-runner.js";
import { type JsonLineHost, startJsonLineHost } from "./json-line-host.js";
import { HOOK_SCRIPT, hookScript, shellQuote } from "./gate-hooks-script.js";
import { hookLimits, runDeadline } from "./gate-hooks-deadline.js";
import { type Answer, type GateHooksOptions, PATH_TOOLS, type StopTimeout, gateAnswerer } from "./gate-hooks-answer.js";

/** The folder under the harness config dir that holds one sub-folder per run with hooks: defined in the plugin API. */
import { GATE_HOOKS_DIR, HOOK_SPEC } from "../../plugin-api.js";
export { GATE_HOOKS_DIR, HOOK_SPEC };

/** Seconds Claude Code gives the PreToolUse hook; past it the hook is killed and the edit goes ahead. */
const PRE_TOOL_TIMEOUT_S = 30;
/** A request line longer than this is refused and the connection closed (the script sends no file content). */
const MAX_REQUEST_BYTES = 64 * 1024;

export interface RunningGateHooks {
  /** The `hooks` block for Claude Code's `--settings`. */
  settings: Record<string, unknown>;
  /** The blocks this call recorded, read from the block record file, in order. */
  blocks(): Promise<GateBlock[]>;
  /** Whether a Stop check is running: the agent is silent while its Stop hook waits, so the stall clock holds. */
  checking(): boolean;
  /** The run timeout, from the start of the hooks: aborts after `timeout_ms` of time with no Stop check running. */
  deadline: AbortSignal;
  /** The most time this call's Stop checks can take together. */
  maxCheckMs: number;
  /** The Stop check that ran out its limit, if one did. */
  stopTimeout(): StopTimeout | null;
  /** The test selection line each Stop check logged, in order. */
  selections(): string[];
  /** Stops the host, aborts a check in progress and removes the hook folder and socket. */
  close(): Promise<void>;
}

/** Writes the hook folder, opens the run's socket and returns the hook settings. */
export async function startGateHooks(o: GateHooksOptions): Promise<RunningGateHooks> {
  const ctl = new AbortController();
  await rm(o.dir, { recursive: true, force: true });
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const answers = await gateAnswerer(o, AbortSignal.any([o.spec.signal, ctl.signal]));
  const host = await startHost(answers.answer, async (a, conn) => {
    if (conn.writable) await answers.sent(a);
  });
  const script = join(o.dir, HOOK_SCRIPT);
  try {
    await writeFile(script, hookScript(), { mode: 0o600 });
    await writeFile(join(o.dir, HOOK_SPEC), `${JSON.stringify(specFile(o.spec, host.socket), null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    await host.close();
    await rm(o.dir, { recursive: true, force: true });
    throw err;
  }
  const command = (event: string) => [process.execPath, script, event].map(shellQuote).join(" ");
  const { stopHookMs, maxCheckMs } = hookLimits(o.spec);
  // A Stop check holds the run timeout, its wait for a test slot included.
  const deadline = runDeadline(o.spec.timeout_ms, () => answers.checking() || (o.spec.test_slot?.waiting() ?? false), o.after);
  return {
    settings: {
      PreToolUse: [{ matcher: PATH_TOOLS.join("|"), hooks: [{ type: "command", command: command("pre_tool_use"), timeout: PRE_TOOL_TIMEOUT_S }] }],
      Stop: [{ hooks: [{ type: "command", command: command("stop"), timeout: Math.ceil(stopHookMs / 1000) }] }],
    },
    blocks: answers.blocks,
    checking: answers.checking,
    deadline: deadline.signal,
    maxCheckMs,
    stopTimeout: answers.stopTimeout,
    selections: answers.selections,
    close: async () => {
      deadline.stop();
      ctl.abort();
      await host.close();
      await rm(o.dir, { recursive: true, force: true });
    },
  };
}

/** The spec file: what the hooks check against, and the socket. No env, no credential, no secret value. */
export function specFile(spec: AgentRunSpec & { gate_hooks: GateHooks }, socket: string): Record<string, unknown> {
  const g = spec.gate_hooks;
  return {
    socket,
    run_id: spec.run_id,
    workdir: spec.sandbox.workdir,
    allowed_paths: g.allowed_paths,
    start_sha: g.start_sha,
    base_sha: g.base_sha,
    limits: g.limits,
    check_commands: g.check_commands,
    stop_checks: g.stop_checks,
    stop_blocks_used: g.stop_blocks_used,
    // With on_tool_call pack checks, the script refuses an edit it could not get an answer for.
    ...(g.on_tool_call ? { fail_closed: true, on_tool_call: g.on_tool_call.checks } : {}),
  };
}

/**
 * The run's socket (`startJsonLineHost`). One JSON line in, one JSON line out, then the connection ends: only the
 * first request on a connection is answered. `sent` records a block before its answer goes out on a connection
 * still open.
 */
function startHost(answer: (req: unknown) => Promise<Answer | null>, sent: (a: Answer, conn: Socket) => Promise<void>): Promise<JsonLineHost> {
  const answered = new WeakSet<Socket>();
  return startJsonLineHost("sf-hooks-", MAX_REQUEST_BYTES, (req, conn) => {
    if (answered.has(conn)) return;
    answered.add(conn);
    void answer(req)
      .then(async (a) => {
        if (a) await sent(a, conn);
        if (conn.writable) conn.end(`${JSON.stringify(a ? { output: a.output } : {})}\n`);
      })
      .catch(() => conn.writable && conn.end("{}\n"));
  });
}
