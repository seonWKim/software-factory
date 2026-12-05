import type { Sandbox, SandboxHandle } from "../sandbox.js";
import type { GuardPolicy } from "./policy.js";

/** What a tool may do. Read, Glob, Grep, Browse: read. Write, Edit: write. Bash: exec. */
export type ToolCapability = "read" | "write" | "exec";

/**
 * Every tool result. A refusal or a sandbox failure is `{ok:false, error}`; tools never throw.
 * `truncated` is present (true) only when the content was cut at the output cap.
 */
export type ToolResult = { ok: true; content: string; truncated?: true } | { ok: false; error: string };

export interface ToolContext {
  sandbox: Sandbox;
  handle: SandboxHandle;
  /** From `guardPolicy`. Every path and env check uses it; nothing comes from the runner. */
  policy: GuardPolicy;
  signal?: AbortSignal;
  /** Browse's HTTP client; absent: the global fetch. Tests pass a fake, so no test reaches the network. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input object. */
  readonly input_schema: Readonly<Record<string, unknown>>;
  readonly capability: ToolCapability;
  /** Validates `input` itself. Resolves to a ToolResult; never rejects. */
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * The tools a schedule's grants hand out (src/core/schedule-grants.ts), passed in so the grant code builds no tool:
 * Write and Edit for the notes grant, and the browser grant's one guarded GET (Browse's, src/worker/tools/browse.ts).
 */
export interface GrantTools {
  Write: ToolSpec;
  Edit: ToolSpec;
  fetchOwnerUrl(url: URL, opts: { fetch?: ToolContext["fetch"]; signal?: AbortSignal }): Promise<string>;
}
