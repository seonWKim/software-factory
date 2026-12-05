import { Grep, Read } from "../../src/worker/tools/index.js";
import { type ToolResult, type ToolSpec } from "../../src/shared/tools/types.js";
import { guardPolicy } from "../../src/shared/tools/policy.js";
import { type AgentRunResult, type AgentRunSpec, type AgentRunner, toolsNotExposedMessage } from "../../src/interfaces/agent-runner.js";
import type { Sandbox } from "../../src/shared/sandbox.js";
import type { ToolResult as BrokerResult } from "../../src/shared/tool-broker.js";
import { type GrantedToolDeps, ToolGate } from "../../src/impl/runner/tool-bridge.js";

// A test-only AgentRunner with no harness of its own (#90, part 3 of 3 for #58). A scripted fake LLM drives
// it; every tool call goes through `ToolSpec.run` from src/worker/tools, so the file guards (deny_paths, `.env`,
// workdir bounds) come from the shared tools, not from this runner. It never reads a file itself.
// Never registered in REGISTRY: tests select it with `withPlugin(REGISTRY, "runner", ...)`.

/** One step of the fake LLM's script: a tool call, or the final answer that ends the run. */
export type ScriptStep = { tool: string; input: unknown } | { final: unknown };

/** What the fake LLM saw back from one tool call: the tool result, as a real model would get it. */
export interface Observation {
  tool: string;
  input: unknown;
  /** A shared file tool's result, or a broker tool's as text, the way the bridge hands it to a model. */
  result: ToolResult;
}

/**
 * A fake LLM that answers from a fixed list of steps, whatever it is told. It records every tool result it
 * is given, so a test can check what came back to the "model".
 */
export class ScriptedLLM {
  readonly observations: Observation[] = [];
  private i = 0;

  constructor(private readonly steps: readonly ScriptStep[]) {}

  /** The next step; `last` is the result of the previous tool call, if any. */
  next(last: Observation | null): ScriptStep {
    if (last) this.observations.push(last);
    const step = this.steps[this.i++];
    if (!step) throw new Error("script ran out of steps before a final answer");
    return step;
  }
}

/** A broker result as the model sees it through the bridge: the content as JSON text, or the error code and message. */
function asText(r: BrokerResult): ToolResult {
  return r.ok ? { ok: true, content: JSON.stringify(r.content ?? null) } : { ok: false, error: `${r.error_code}: ${r.message}` };
}

/** The shared tools this runner exposes. Only these two: the scripted tasks are read-only. */
const RUNNER_TOOLS: readonly ToolSpec[] = [Read, Grep];

export class ScriptedRunner implements AgentRunner {
  /**
   * `tools`: the broker and scanner granted tools go through. Given: a step naming a tool that is not one of the
   * shared file tools goes to the run's ToolGate (the same gate the Claude Code runner's bridge uses), which
   * refuses any name the run was not granted. Absent: the runner exposes no tools and refuses a run with grants.
   */
  constructor(
    private readonly sandbox: Sandbox,
    private readonly llm: ScriptedLLM,
    private readonly tools?: GrantedToolDeps,
  ) {}

  get exposes_tools(): boolean {
    return this.tools !== undefined;
  }

  async run(spec: AgentRunSpec): Promise<AgentRunResult> {
    if (spec.tool_grants.length > 0 && !this.tools) {
      const none = { input_tokens: 0, output_tokens: 0, cost_usd: null };
      return { status: "failed", output: null, transcript: "", usage: none, error: toolsNotExposedMessage(spec.tool_grants) };
    }
    const gate = this.tools ? new ToolGate(this.tools, spec) : null;
    // The one policy every shared tool enforces, built from the spec only: nothing here checks a path.
    const policy = guardPolicy({
      workdir: spec.sandbox.workdir,
      deny_paths: spec.deny_paths,
      writable_paths: spec.writable_paths,
      env_allowlist: spec.env_allowlist,
    });
    const ctx = { sandbox: this.sandbox, handle: spec.sandbox, policy, signal: spec.signal };
    const transcript: string[] = [];
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null, model: null };
    let last: Observation | null = null;
    try {
      for (;;) {
        if (spec.signal.aborted) return { status: "aborted", output: null, transcript: transcript.join("\n"), usage };
        const step = this.llm.next(last);
        if ("final" in step) {
          transcript.push(`final: ${JSON.stringify(step.final)}`);
          return { status: "completed", output: step.final, transcript: transcript.join("\n"), usage };
        }
        const tool = RUNNER_TOOLS.find((t) => t.name === step.tool && spec.tools.some((s) => s.name === t.name));
        const isFileTool = RUNNER_TOOLS.some((t) => t.name === step.tool);
        const result: ToolResult = tool
          ? await tool.run(step.input, ctx)
          : gate && !isFileTool
            ? asText(await gate.call(step.tool, step.input))
            : { ok: false, error: `tool ${step.tool} is not available to this run` };
        transcript.push(`tool_use ${step.tool} ${JSON.stringify(step.input)}`);
        transcript.push(`tool_result ${JSON.stringify(result)}`);
        last = { tool: step.tool, input: step.input, result };
      }
    } catch (err) {
      return { status: "failed", output: null, transcript: transcript.join("\n"), usage, error: String(err) };
    }
  }
}
