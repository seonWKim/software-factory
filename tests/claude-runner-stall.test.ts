import { describe, expect, it } from "vitest";
import type { RunId, WorkItemId } from "../src/shared/types.js";
import { Read } from "../src/core/tools/index.js";
import { ClaudeCodeRunner, buildClaudeArgs } from "../src/impl/runner/claude-code-runner.js";
import type { AgentRunSpec } from "../src/interfaces/agent-runner.js";
import type { ExecOptions, ExecResult, Sandbox } from "../src/interfaces/sandbox.js";

// Design §5 Restarts, stall detection: the runner reads the CLI's streamed events (stream-json) and ends a run
// that printed nothing for stall_ms while no tool call was open, with status `stalled`, long before
// run_timeout_ms.

const STALL_MS = 120;
const TIMEOUT_MS = 30_000;

/** Waits `ms`, or less when `signal` aborts first. */
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Waits until `signal` aborts, or `max` ms (the fake's own run timeout). */
const untilAborted = (signal: AbortSignal | undefined, max = TIMEOUT_MS) => wait(max, signal);

type Script = (opts: ExecOptions, out: (line: unknown) => void) => Promise<{ exit_code: number }>;

function runnerWith(script: Script) {
  const sandbox: Sandbox = {
    create: async () => ({ id: "s", workdir: "/w" }),
    updateBase: async () => "base",
    exec: async (_h, _cmd, opts): Promise<ExecResult> => {
      let stdout = "";
      const out = (line: unknown) => {
        const chunk = `${JSON.stringify(line)}\n`;
        stdout += chunk;
        opts.onStdout?.(chunk);
      };
      const { exit_code } = await script(opts, out);
      return { exit_code, signal: null, stdout, stderr: "", timed_out: false };
    },
    copyIn: async () => {},
    copyOut: async () => {},
    destroy: async () => {},
  };
  const homes = `${process.env.TMPDIR ?? "/tmp"}/sf-runner-stall-test`;
  return new ClaudeCodeRunner({
    sandbox,
    secrets: { get: async () => ({ reveal: () => "x" }) as never, valuesForScan: async () => [] },
    claudeConfigDir: `${homes}/cfg`,
    homesDir: homes,
    models: { cheap: "haiku", standard: "sonnet", strong: "opus" },
  });
}

const spec = (): AgentRunSpec => ({
  run_id: "run_1" as RunId,
  work_item_id: "wi_1" as WorkItemId,
  role: "triage",
  sandbox: { id: "s", workdir: "/w" },
  system_prompt: "s",
  prompt: "p",
  tools: [Read],
  tool_grants: [],
  lease_token: 1,
  env_allowlist: {},
  deny_paths: [],
  writable_paths: [],
  model_class: "cheap",
  timeout_ms: TIMEOUT_MS,
  stall_ms: STALL_MS,
  first_output_ms: STALL_MS,
  signal: new AbortController().signal,
});

const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  total_cost_usd: 0.01,
  usage: { input_tokens: 3, output_tokens: 4 },
};
const text = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const toolUse = (id: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
const retry = { type: "system", subtype: "api_retry", attempt: 1 };
const toolResult = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

describe("ClaudeCodeRunner: stall detection", () => {
  it("asks the CLI for streamed events", () => {
    const args = buildClaudeArgs(spec(), "haiku");
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args).toContain("--verbose");
  });

  it("a CLI that prints nothing ends `stalled` at about stall_ms, not at run_timeout_ms", async () => {
    const started = Date.now();
    const r = await runnerWith(async (opts) => {
      await untilAborted(opts.signal);
      return { exit_code: 143 };
    }).run(spec());
    const took = Date.now() - started;
    expect(r.status).toBe("stalled");
    expect(r.error).toContain(`${STALL_MS}`);
    expect(took).toBeGreaterThanOrEqual(STALL_MS - 10);
    expect(took).toBeLessThan(TIMEOUT_MS / 3);
  });

  it("silence after some events is a stall too", async () => {
    const r = await runnerWith(async (opts, out) => {
      out({ type: "system", subtype: "init" });
      out(text("thinking"));
      await untilAborted(opts.signal);
      return { exit_code: 143 };
    }).run(spec());
    expect(r.status).toBe("stalled");
  });

  it("events at intervals shorter than stall_ms, then a result, end `completed`", async () => {
    const r = await runnerWith(async (opts, out) => {
      out({ type: "system", subtype: "init" });
      for (let i = 0; i < 6; i++) {
        await wait(STALL_MS / 3, opts.signal);
        out(text(`step ${i}`));
      }
      out(RESULT);
      return { exit_code: 0 };
    }).run(spec());
    expect(r.status).toBe("completed");
    expect(r.output).toBe("done");
    expect(r.usage).toMatchObject({ input_tokens: 3, output_tokens: 4, cost_usd: 0.01 });
  });

  it("an open tool call past stall_ms is not a stall; the clock starts again once it returns", async () => {
    const r = await runnerWith(async (opts, out) => {
      out(toolUse("toolu_1"));
      await wait(STALL_MS * 3, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(toolResult("toolu_1"));
      out(RESULT);
      return { exit_code: 0 };
    }).run(spec());
    expect(r.status).toBe("completed");

    const stalled = await runnerWith(async (opts, out) => {
      out(toolUse("toolu_1"));
      await wait(STALL_MS * 2, opts.signal);
      out(toolResult("toolu_1"));
      await untilAborted(opts.signal);
      return { exit_code: 143 };
    }).run(spec());
    expect(stalled.status).toBe("stalled");
  });

  it("an abort from the worker stays `aborted`, not `stalled`", async () => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), STALL_MS / 3);
    const r = await runnerWith(async (opts) => {
      await untilAborted(opts.signal);
      return { exit_code: 143 };
    }).run({ ...spec(), signal: ctl.signal });
    expect(r.status).toBe("aborted");
  });

  it("reads the outcome from the last result event: a 429 is still rate_limited", async () => {
    const r = await runnerWith(async (_opts, out) => {
      out({ type: "system", subtype: "init" });
      out({ type: "result", is_error: true, result: "limit reached|1762000200", api_error_status: 429 });
      return { exit_code: 1 };
    }).run(spec());
    expect(r).toMatchObject({ status: "rate_limited", reset_at: "2025-11-01T12:30:00.000Z" });
  });
});

describe("ClaudeCodeRunner: only model output restarts the stall clock (issue #215)", () => {
  /** Prints a system event every `every` ms until aborted. */
  const systemOnly = (every: number) => async (opts: ExecOptions, out: (line: unknown) => void) => {
    out({ type: "system", subtype: "init" });
    while (!opts.signal?.aborted) {
      await wait(every, opts.signal);
      if (!opts.signal?.aborted) out(retry);
    }
    return { exit_code: 143 };
  };

  it("a CLI that prints only system events for longer than stall_ms ends `stalled`", async () => {
    const started = Date.now();
    const r = await runnerWith(systemOnly(STALL_MS / 4)).run({ ...spec(), first_output_ms: TIMEOUT_MS });
    const took = Date.now() - started;
    expect(r.status).toBe("stalled");
    expect(r.error).toContain("stall_ms");
    expect(took).toBeLessThan(TIMEOUT_MS / 3);
  });

  it("an assistant event before first_output_ms, then the result before stall_ms, ends `completed`", async () => {
    const r = await runnerWith(async (opts, out) => {
      out({ type: "system", subtype: "init" });
      await wait(STALL_MS * 2, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(text("hello"));
      await wait(STALL_MS * 0.5, opts.signal);
      out(RESULT);
      return { exit_code: 0 };
    }).run({ ...spec(), stall_ms: STALL_MS * 3, first_output_ms: STALL_MS * 3 });
    expect(r.status).toBe("completed");
  });

  it("only system events, with first_output_ms shorter than stall_ms, end `stalled` at about first_output_ms", async () => {
    const started = Date.now();
    const r = await runnerWith(systemOnly(STALL_MS / 4)).run({ ...spec(), stall_ms: TIMEOUT_MS, first_output_ms: STALL_MS });
    const took = Date.now() - started;
    expect(r.status).toBe("stalled");
    expect(r.error).toContain("first_output_ms");
    expect(r.error).toContain(`${STALL_MS}`);
    expect(took).toBeGreaterThanOrEqual(STALL_MS - 10);
    expect(took).toBeLessThan(STALL_MS * 4);
  });

  it("system events after the last model output do not restart the stall clock", async () => {
    const started = Date.now();
    const r = await runnerWith(async (opts, out) => {
      out(text("thinking"));
      while (!opts.signal?.aborted) {
        await wait(STALL_MS / 4, opts.signal);
        if (!opts.signal?.aborted) out(retry);
      }
      return { exit_code: 143 };
    }).run({ ...spec(), first_output_ms: TIMEOUT_MS });
    expect(r.status).toBe("stalled");
    expect(Date.now() - started).toBeLessThan(STALL_MS * 4);
  });

  it("thinking-tokens events count as model output: long thinking past first_output_ms and stall_ms is no stall", async () => {
    const r = await runnerWith(async (opts, out) => {
      out({ type: "system", subtype: "init" });
      for (let i = 0; i < 8 && !opts.signal?.aborted; i++) {
        await wait(STALL_MS / 4, opts.signal);
        out({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50 * (i + 1) });
      }
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(text("done thinking"));
      out(RESULT);
      return { exit_code: 0 };
    }).run({ ...spec(), first_output_ms: STALL_MS });
    expect(r.status).toBe("completed");
  });

  it("a tool_result restarts the stall clock", async () => {
    const r = await runnerWith(async (opts, out) => {
      out(toolUse("toolu_1"));
      await wait(STALL_MS / 2, opts.signal);
      out(toolResult("toolu_1"));
      await wait(STALL_MS * 0.7, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(RESULT);
      return { exit_code: 0 };
    }).run(spec());
    expect(r.status).toBe("completed");
  });

  it("calls on_output for each chunk of model output (assistant, thinking, tool result), never for other system events", async () => {
    const seen: string[] = [];
    let last = "";
    const r = await runnerWith(async (_opts, out) => {
      for (const [name, event] of [
        ["init", { type: "system", subtype: "init" }], ["retry", retry], ["thinking", { type: "system", subtype: "thinking_tokens", estimated_tokens: 5 }],
        ["assistant", toolUse("toolu_1")], ["tool_result", toolResult("toolu_1")], ["result", RESULT],
      ] as const) {
        last = name;
        out(event);
      }
      return { exit_code: 0 };
    }).run({ ...spec(), on_output: () => seen.push(last) });
    expect(r.status).toBe("completed");
    expect(seen).toEqual(["thinking", "assistant", "tool_result"]);
  });
});

// The 2026-11-19/20 resolve stalls: every stored detail named stall_ms. The agent started its checks as a background
// task (Bash run_in_background): the tool call returned at once, so no tool call was open while the model waited
// for the task's notification, and the run was ended as stalled with the task still running.
describe("ClaudeCodeRunner: a running background task holds the stall clock like an open tool call", () => {
  const resolve = (): AgentRunSpec => ({ ...spec(), role: "resolve" });
  const bgCheck = (id: string) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test", run_in_background: true } }] },
  });
  const taskStarted = (task_id: string) => ({ type: "system", subtype: "task_started", task_id, description: "Run full test suite" });
  const taskDone = (task_id: string) => ({ type: "system", subtype: "task_notification", task_id, status: "completed", summary: "Run full test suite" });
  const tasksChanged = (ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ id })) });

  /** The stored stalls' stream: the check started in the background, its tool call answered at once. */
  const startBackgroundCheck = (out: (line: unknown) => void) => {
    out(text("running the checks"));
    out(bgCheck("toolu_bg"));
    out(toolResult("toolu_bg"));
    out(taskStarted("task_1"));
  };

  it("a resolve run whose background check is silent past stall_ms is not stalled while the task runs", async () => {
    const r = await runnerWith(async (opts, out) => {
      startBackgroundCheck(out);
      await wait(STALL_MS * 3, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(taskDone("task_1"));
      out(text("checks pass"));
      out(RESULT);
      return { exit_code: 0 };
    }).run(resolve());
    expect(r.status).toBe("completed");
  });

  it("once the task's notification arrives the clock runs again, and the error still names stall_ms", async () => {
    const r = await runnerWith(async (opts, out) => {
      startBackgroundCheck(out);
      await wait(STALL_MS * 2, opts.signal);
      out(taskDone("task_1"));
      await untilAborted(opts.signal);
      return { exit_code: 143 };
    }).run(resolve());
    expect(r.status).toBe("stalled");
    expect(r.error).toBe(`no model output for stall_ms (${STALL_MS} ms) with no tool call open`);
  });

  it("a killed task, or an empty background task list, ends the hold", async () => {
    for (const end of [{ type: "system", subtype: "task_updated", task_id: "task_1", status: "killed" }, tasksChanged([])]) {
      const r = await runnerWith(async (opts, out) => {
        startBackgroundCheck(out);
        out(end);
        await untilAborted(opts.signal);
        return { exit_code: 143 };
      }).run(resolve());
      expect(r.status).toBe("stalled");
    }
  });

  it("a non-empty background task list holds the clock until it empties", async () => {
    const r = await runnerWith(async (opts, out) => {
      out(text("start"));
      out(tasksChanged(["task_9"]));
      await wait(STALL_MS * 3, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(tasksChanged([]));
      out(RESULT);
      return { exit_code: 0 };
    }).run(resolve());
    expect(r.status).toBe("completed");
  });

  it("a background task that never ends is left to the run timeout, not the stall watch", async () => {
    const r = await runnerWith(async (opts, out) => {
      startBackgroundCheck(out);
      await untilAborted(opts.signal, STALL_MS * 3);
      return { exit_code: 143 };
    }).run({ ...resolve(), timeout_ms: STALL_MS * 3 });
    expect(r.status).not.toBe("stalled");
  });

  it("a resolve run's foreground check, silent past stall_ms, is not stalled while its tool call is open", async () => {
    const r = await runnerWith(async (opts, out) => {
      out(toolUse("toolu_check"));
      await wait(STALL_MS * 3, opts.signal);
      if (opts.signal?.aborted) return { exit_code: 143 };
      out(toolResult("toolu_check"));
      out(RESULT);
      return { exit_code: 0 };
    }).run(resolve());
    expect(r.status).toBe("completed");
  });

  it("asks the CLI to keep checks in the foreground: background tasks are off for every run", async () => {
    for (const role of ["resolve", "implement"] as const) {
      let env: Record<string, string> = {};
      await runnerWith(async (opts, out) => {
        env = { ...opts.env };
        out(RESULT);
        return { exit_code: 0 };
      }).run({ ...spec(), role });
      expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    }
  });
});
