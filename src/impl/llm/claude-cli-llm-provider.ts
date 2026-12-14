import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { LLMMessage, LLMProvider, LLMRequest, LLMResponse, LLMTool, LLMToolCall } from "../../shared/llm-provider.js";
import type { SecretStore } from "../../shared/secret-store.js";
import { runProcess, type RunProcessOptions } from "../process/run-process.js";
import { buildAgentEnv, harnessCredential, parseJsonResult } from "../runner/claude-code-runner.js";

/**
 * Anthropic via the Claude Code CLI on the subscription login (D2). One turn. The CLI runs with no tools of its own
 * (`--tools ""`), so offered tools are carried in the reply's shape (docs/plugins/llm-provider.md): the system prompt
 * lists each tool with its arguments' schema, `--json-schema` makes the reply `{ tool_calls, answer }`, and a reply
 * with tool calls is returned as `tool_calls` for the caller to run. Earlier tool calls and their results are sent as
 * text in the prompt. The provider never runs a tool. Tools with an output schema are refused (stop_reason "error").
 * A call whose messages carry images (design 04-chat-agent) sends the prompt as one stream-json user message on stdin
 * (`--input-format stream-json`, which needs `--output-format stream-json` and `--verbose`): each message's text, and
 * after a message's text its images as base64 image blocks, in order, so no image is written to a file. The last
 * `result` event is the object `--output-format json` prints.
 * A call with `onText` (design 04-chat-agent) runs with `--output-format stream-json --verbose
 * --include-partial-messages` and hands each text piece of the answer to it as the CLI prints it (`textPieces`): the
 * text deltas, or with tools offered the answer field of the structured reply as its JSON streams in, only in a reply
 * that asks for no tool. The last `result` event is the answer, as without it.
 * With tools offered, the call is one model turn and ends at its `result` event (`callWithTools`): the CLI's own second
 * model call, after a turn that did not use the reply's shape, and its slow exit are not waited for.
 */
export class ClaudeCliLLMProvider implements LLMProvider {
  constructor(
    private readonly opts: {
      secrets: SecretStore;
      claudeConfigDir: string;
      workDir: string;
      models: { cheap: string; standard: string; strong: string };
      claudeBin?: string;
    },
  ) {}

  async complete(req: LLMRequest): Promise<LLMResponse> {
    let usage: LLMResponse["usage"] = { input_tokens: 0, output_tokens: 0, cost_usd: null };
    if (req.data_env === "prod") return { text: "", stop_reason: "refused", usage };
    const tools = req.tools ?? [];
    if (tools.length > 0 && req.output_schema !== undefined) {
      return { text: "claude-cli: tools with an output schema are not supported in one call", stop_reason: "error", usage };
    }

    await mkdir(join(this.opts.workDir, "tmp"), { recursive: true });
    const env = buildAgentEnv({ env_allowlist: {} }, await harnessCredential(this.opts.secrets), {
      home: this.opts.workDir,
      claudeConfigDir: this.opts.claudeConfigDir,
      path: process.env.PATH ?? "/usr/bin:/bin",
    });
    const withImages = req.messages.some((m) => (m.images?.length ?? 0) > 0);
    const streamed = withImages || req.onText !== undefined || tools.length > 0;
    const system = tools.length > 0 ? [req.system, toolsSection(tools)].filter((x) => x).join("\n\n") : req.system;
    const schema = tools.length > 0 ? toolReplySchema(tools) : req.output_schema;
    const args = [
      this.opts.claudeBin ?? "claude", "-p",
      ...(withImages ? ["--input-format", "stream-json"] : []),
      ...(streamed ? ["--output-format", "stream-json", "--verbose"] : ["--output-format", "json"]),
      ...(req.onText !== undefined ? ["--include-partial-messages"] : []),
      "--tools", "",
      "--setting-sources", "project",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--model", this.opts.models[req.model_class],
      ...(system ? ["--system-prompt", system] : []),
      ...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
      ...(req.effort !== undefined ? ["--effort", req.effort] : []),
    ];
    const opts: RunProcessOptions = {
      cwd: this.opts.workDir,
      env,
      stdin: withImages ? imageInput(req.messages) : req.messages.map(promptPart).join("\n\n"),
      ...(req.signal !== undefined && { signal: req.signal }),
      ...(req.onText !== undefined && { onStdout: textPieces(tools.length > 0, req.onText) }),
    };
    if (tools.length > 0) return callWithTools(args, opts, tools, req.onText);
    const r = await runProcess(args, opts);
    try {
      const out = parseJsonResult(r.stdout);
      if (out === null) throw new Error("no result");
      usage = usageOf(out);
      return {
        text: out.result ?? "",
        ...(out.structured_output !== undefined && { parsed: out.structured_output }),
        stop_reason: out.is_error ? "error" : "end",
        usage,
      };
    } catch {
      return { text: "", stop_reason: "error", usage };
    }
  }
}

const usageOf = (out: NonNullable<ReturnType<typeof parseJsonResult>>): LLMResponse["usage"] => ({
  input_tokens: out.usage?.input_tokens ?? 0,
  output_tokens: out.usage?.output_tokens ?? 0,
  cost_usd: out.total_cost_usd ?? null,
});

/**
 * A call that offers tools. The model often names an offered tool directly or answers in plain text instead of using
 * the reply's shape; the CLI then makes a second model call to have it said again. So the CLI gets one turn
 * (`--max-turns 1`) and such a turn is read as what it says (`firstTurn`). A turn that says neither (a reply that does not
 * match the shape, a tool not offered) is run again without the limit, and the usage of both is summed.
 */
async function callWithTools(args: readonly string[], opts: RunProcessOptions, tools: readonly LLMTool[], onText?: (piece: string) => void): Promise<LLMResponse> {
  const stdout = await untilResult([...args, "--max-turns", "1"], opts);
  const out = parseJsonResult(stdout);
  if (out === null) return { text: "", stop_reason: "error", usage: { input_tokens: 0, output_tokens: 0, cost_usd: null } };
  const usage = usageOf(out);
  if (!out.is_error) return toolReply(out.structured_output, usage);
  if (out.subtype !== "error_max_turns") return { text: out.result ?? "", stop_reason: "error", usage };
  const said = firstTurn(stdout, tools);
  if (said !== null) {
    if (said.answer !== "") onText?.(said.answer);
    return toolReply(said, usage);
  }
  if (opts.signal?.aborted) return { text: "", stop_reason: "error", usage };
  const again = parseJsonResult(await untilResult(args, opts));
  if (again === null) return { text: "", stop_reason: "error", usage: { ...usage, cost_usd: null } };
  const second = usageOf(again);
  const both = {
    input_tokens: usage.input_tokens + second.input_tokens,
    output_tokens: usage.output_tokens + second.output_tokens,
    cost_usd: usage.cost_usd === null || second.cost_usd === null ? null : usage.cost_usd + second.cost_usd,
  };
  return again.is_error ? { text: again.result ?? "", stop_reason: "error", usage: both } : toolReply(again.structured_output, both);
}

/**
 * The CLI's stdout up to its `result` event, which holds the answer and the cost: the CLI takes about 0.6 s more to
 * exit, and does so on its own. A CLI that ends without one answers its whole stdout; one that cannot start throws.
 */
function untilResult(args: readonly string[], opts: RunProcessOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let line = 0; // where the line still being written starts
    const onStdout = (chunk: string): void => {
      opts.onStdout?.(chunk);
      stdout += chunk;
      for (let end = stdout.indexOf("\n", line); end !== -1; end = stdout.indexOf("\n", line)) {
        const text = stdout.slice(line, end);
        line = end + 1;
        if (text.includes('"type":"result"') && parseJsonResult(text)?.type === "result") resolve(stdout.slice(0, line));
      }
    };
    runProcess(args, { ...opts, onStdout }).then((r) => resolve(r.stdout), reject);
  });
}

/**
 * A model turn that did not use the reply's shape, as the reply it means: its calls of offered tools by name, or its
 * plain text as the answer. Null when it is neither: a call of another name (the reply's own shape refused too), or nothing.
 */
function firstTurn(stdout: string, tools: readonly LLMTool[]): { answer: string; tool_calls: { name: string; arguments: unknown }[] } | null {
  const offered = new Map(tools.map((t) => [t.name, t]));
  const tool_calls: { name: string; arguments: unknown }[] = [];
  let answer = "";
  for (const line of stdout.split("\n")) {
    const event = parsedOr(line) as { type?: string; message?: { content?: { type: string; text?: string; name?: string; input?: Record<string, unknown> }[] } };
    if (event.type !== "assistant") continue;
    for (const block of event.message?.content ?? []) {
      if (block.type === "text") answer += block.text ?? "";
      if (block.type !== "tool_use") continue;
      const tool = offered.get(block.name ?? "");
      if (tool === undefined) return null;
      tool_calls.push({ name: tool.name, arguments: typedArguments(tool, block.input ?? {}) });
    }
  }
  if (tool_calls.length > 0) return { answer: "", tool_calls };
  return answer.trim() === "" ? null : { answer, tool_calls };
}

/**
 * The arguments of a call made by name: the CLI does not know the tool's schema, so it passes an object, a list or a
 * number as its JSON text. A text the tool's schema does not take as text is read as JSON; one that is not JSON stays.
 */
function typedArguments(tool: LLMTool, input: Record<string, unknown>): Record<string, unknown> {
  const props = (tool.parameters.properties ?? {}) as Record<string, { type?: string | string[] } | undefined>;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    const type = props[key]?.type;
    return [key, typeof value === "string" && type !== undefined && ![type].flat().includes("string") ? parsedOr(value) : value];
  }));
}

/**
 * A stdout reader for `--include-partial-messages` that hands `onText` each new piece of the answer: the
 * `text_delta`s, or with tools (`structured`) the `answer` string of the structured reply's JSON as its
 * `input_json_delta`s arrive, decoded, once its `tool_calls` is known to be empty. A step that asks for tools streams
 * nothing, so the pieces are only the final answer (the schema puts `tool_calls` first, so that answer streams as it is
 * written). A new message starts its answer again. A line that is not an event is skipped.
 */
export function textPieces(structured: boolean, onText: (piece: string) => void): (chunk: string) => void {
  let partial = "";
  let json = "";
  let sent = 0;
  const event = (line: string): void => {
    let e: { type?: string; event?: { type?: string; delta?: { type?: string; text?: unknown; partial_json?: unknown } } };
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.type !== "stream_event" || e.event === undefined) return;
    if (e.event.type === "message_start") {
      json = "";
      sent = 0;
      return;
    }
    const delta = e.event.type === "content_block_delta" ? e.event.delta : undefined;
    if (!structured && delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") onText(delta.text);
    if (structured && delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
      json += delta.partial_json;
      const reply = replySoFar(json);
      if (reply.calls === "none" && reply.answer.length > sent) {
        onText(reply.answer.slice(sent));
        sent = reply.answer.length;
      }
    }
  };
  return (chunk) => {
    partial += chunk;
    const lines = partial.split("\n");
    partial = lines.pop()!;
    for (const line of lines) if (line.trim() !== "") event(line.trim());
  };
}

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * A structured reply's JSON object that may still be cut off, as far as it goes: the decoded text of its top-level
 * `answer` string, up to its last whole character or escape (empty before the field starts), and whether its
 * top-level `tool_calls` is an empty list (`none`), holds a call (`some`), or is not known yet (null).
 */
export function replySoFar(json: string): { answer: string; calls: "none" | "some" | null } {
  let depth = 0;
  let i = 0;
  let key: string | null = null;
  let answer = "";
  let calls: "none" | "some" | null = null;
  while (i < json.length) {
    const ch = json[i]!;
    if (ch === '"') {
      const atTop = depth === 1;
      const { text, end } = readString(json, i + 1);
      if (key === "answer" && atTop) answer = text;
      if (end === -1) break;
      if (atTop && key === null) {
        let j = end;
        while (j < json.length && /\s/.test(json[j]!)) j++;
        key = json[j] === ":" ? text : null;
        i = j + 1;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === "[" && depth === 1 && key === "tool_calls") {
      const next = json.slice(i + 1).trimStart()[0];
      if (next !== undefined) calls = next === "]" ? "none" : "some";
    }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) key = null;
    i++;
  }
  return { answer, calls };
}

/** A JSON string read from `start` (after its quote): its decoded text and the index after its closing quote, -1 when cut off. */
function readString(json: string, start: number): { text: string; end: number } {
  let text = "";
  let i = start;
  while (i < json.length) {
    const ch = json[i]!;
    if (ch === '"') return { text, end: i + 1 };
    if (ch !== "\\") {
      text += ch;
      i++;
      continue;
    }
    const next = json[i + 1];
    if (next === undefined) break;
    if (next === "u") {
      const hex = json.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      text += String.fromCharCode(Number.parseInt(hex, 16));
      i += 6;
      continue;
    }
    text += ESCAPES[next] ?? next;
    i += 2;
  }
  return { text, end: -1 };
}

/**
 * The messages as one stream-json user message: the prompt text of each message, joined as the plain prompt joins
 * them, and right after a message's text its images, in order, each a base64 image block.
 */
function imageInput(messages: readonly LLMMessage[]): string {
  const content: Record<string, unknown>[] = [];
  let text = "";
  for (const m of messages) {
    text += `${text === "" ? "" : "\n\n"}${promptPart(m)}`;
    if (!m.images?.length) continue;
    content.push({ type: "text", text }, ...m.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } })));
    text = "";
  }
  if (text !== "") content.push({ type: "text", text });
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

/** One message as prompt text; an assistant's tool calls and a tool's result are written out, so a later call sees them. */
function promptPart(m: LLMMessage): string {
  if (m.role === "tool") return `TOOL RESULT (${m.tool_call_id ?? "?"}):\n${m.content}`;
  const calls = m.tool_calls ?? [];
  if (m.role === "assistant" && calls.length > 0) {
    const asked = calls.map((c) => ({ id: c.id, name: c.name, arguments: parsedOr(c.arguments) }));
    return `ASSISTANT (tool calls):\n${m.content ? `${m.content}\n` : ""}${JSON.stringify(asked)}`;
  }
  return `${m.role.toUpperCase()}:\n${m.content}`;
}

const parsedOr = (text: string): unknown => {
  try {
    return text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    return text;
  }
};

/** The system prompt's part that names the tools and how to ask for them in the reply's shape. */
function toolsSection(tools: readonly LLMTool[]): string {
  return [
    "## Tools",
    "The caller runs these tools for you. They are not in your own tool list: calling one by name fails with \"No such tool available\", so never do that.",
    "To use one, end your turn with your structured output holding it in tool_calls (its name and its arguments object) and answer empty; you may list several. The caller runs each one and sends its result back in a TOOL RESULT message in the next turn; then answer, or ask for more tools.",
    "When you have the answer, put it in answer and leave tool_calls empty. Never say a tool is unavailable: ask for it in tool_calls.",
    ...tools.map((t) => `- ${t.name}: ${t.description} Arguments schema: ${JSON.stringify(t.parameters)}`),
  ].join("\n");
}

/** The reply's shape when tools are offered: an answer, or tool calls naming only offered tools. */
function toolReplySchema(tools: readonly LLMTool[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      tool_calls: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string", enum: tools.map((t) => t.name) }, arguments: { type: "object" } },
          required: ["name", "arguments"],
          additionalProperties: false,
        },
      },
      answer: { type: "string" },
    },
    required: ["tool_calls", "answer"],
    additionalProperties: false,
  };
}

/** The CLI's structured output as an answer: its text, or its tool calls each with a new id; another shape is "error". */
function toolReply(out: unknown, usage: LLMResponse["usage"]): LLMResponse {
  const o = out as { answer?: unknown; tool_calls?: unknown } | undefined;
  const calls = o?.tool_calls;
  const shaped = typeof o === "object" && o !== null && typeof o.answer === "string" && Array.isArray(calls)
    && calls.every((c) => typeof c === "object" && c !== null && typeof (c as { name?: unknown }).name === "string");
  if (!shaped) return { text: "claude-cli: the reply was not an answer or tool calls", stop_reason: "error", usage };
  const tool_calls: LLMToolCall[] = (calls as { name: string; arguments?: unknown }[]).map((c) => ({
    id: `call_${randomUUID()}`,
    name: c.name,
    arguments: JSON.stringify(c.arguments ?? {}),
  }));
  return { text: o.answer as string, ...(tool_calls.length > 0 && { tool_calls }), stop_reason: "end", usage };
}
