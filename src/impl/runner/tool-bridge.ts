// The tool bridge's worker side (architecture §5, granted tools). For a run with granted broker tools the runner
// opens a local socket that only this run's bridge is told about; every request on it, whoever sends it, goes
// through ToolGate: the grant list, the lease, the broker's own call (which attaches any credential and fences on
// the lease token), then the egress scan of the result, then the output cap. Nothing here hands a credential to the
// agent side. A run's pack MCP servers (design 11-packs, issue #596) are started by the runner (pack-mcp-client.ts);
// each gets its own bridge entry in the agent's MCP config, and its calls pass the same gate: lease, scan, cap.

import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRunSpec } from "../../shared/agent-runner.js";
import type { Sandbox } from "../../shared/sandbox.js";
import { OUTPUT_CAP, guardPolicy } from "../../shared/tools/policy.js";
import type { ToolContext, ToolSpec } from "../../shared/tools/types.js";
import type { EgressScanner } from "../../shared/egress-scanner.js";
import type { ToolBroker, ToolCallContext, ToolDescriptor, ToolResult } from "../../shared/tool-broker.js";
import { type JsonLineHost, startJsonLineHost } from "./json-line-host.js";
import { type RunningMcpServer, startPackMcpServer } from "./pack-mcp-client.js";
import { type HostReply, type HostTool, mcpToolName } from "./tool-bridge-mcp.js";

/** What a runner needs to expose granted tools: the broker that serves them and the scanner for their results. */
export interface GrantedToolDeps {
  broker: ToolBroker;
  scanner: EgressScanner;
}

/** `sandbox.workdir` is the run folder, where a result over the cap is written; without it such a result is cut. */
type GateSpec = Pick<AgentRunSpec, "run_id" | "work_item_id" | "lease_token" | "tool_grants" | "signal"> & {
  sandbox?: Pick<AgentRunSpec["sandbox"], "workdir">;
};

/**
 * A run's own tools the harness has no built-in for (design 05-browser): the Browser tool. The bridge serves them
 * beside the granted broker tools, read ones only, so a write-capable Browser is never offered and a call to it is
 * refused as not granted.
 */
export const BRIDGED_TOOLS: ReadonlySet<string> = new Set(["Browser"]);
/** The run's tools the bridge serves. */
export const bridgedTools = (tools: readonly ToolSpec[] = []): ToolSpec[] => tools.filter((t) => BRIDGED_TOOLS.has(t.name));
/** The run's tools the harness has built in, named in `--tools`. */
export const harnessTools = (tools: readonly ToolSpec[]): ToolSpec[] => tools.filter((t) => !BRIDGED_TOOLS.has(t.name));

/** A run's bridged tools and the context they run in: the run's sandbox, handle and guard policy. */
export interface OwnTools {
  tools: readonly ToolSpec[];
  ctx: ToolContext;
}

/** The bridged tools of `spec`, run in its own folder under its own path guards. */
export function ownTools(spec: Pick<AgentRunSpec, "tools" | "sandbox" | "deny_paths" | "writable_paths" | "readable_paths" | "env_allowlist" | "signal">, sandbox: Sandbox): OwnTools {
  const policy = guardPolicy({
    workdir: spec.sandbox.workdir, deny_paths: spec.deny_paths, writable_paths: spec.writable_paths, readable_paths: spec.readable_paths ?? [], env_allowlist: spec.env_allowlist,
  });
  return { tools: bridgedTools(spec.tools), ctx: { sandbox, handle: spec.sandbox, policy, signal: spec.signal } };
}

/** The error codes a granted-tool call returns to the agent when the gate, not the tool, answers. */
export const NOT_GRANTED = "not_granted";
export const LEASE_LOST = "lease_lost";
export const EGRESS_BLOCKED = "egress_blocked";

/** A result whose text is longer than this many bytes goes to a file in the run folder (the shared tools' cap). */
export const RESULT_CAP_BYTES = OUTPUT_CAP;
/** The bytes of a capped result the agent still gets in place. */
export const RESULT_PREVIEW_BYTES = 2 * 1024;
/** The run folder's subfolder for capped results; it holds a `.gitignore` of `*`, so no result is ever committed. */
export const RESULT_DIR = ".factory-tool-results";

/**
 * One run's granted tools. `list` is what the agent may see; `call` is the only way a call reaches the broker:
 * a name outside the grant list (or not read-only) is refused without calling the broker, a run that lost its
 * lease gets `lease_lost` without calling it, a result the egress scan flags is withheld, and a result over the cap
 * comes back as its file's path and its first 2 KB.
 */
export class ToolGate {
  private readonly ctx: ToolCallContext;
  private capped = 0;

  constructor(
    private readonly deps: GrantedToolDeps,
    private readonly spec: GateSpec,
    /** The run's started pack MCP servers; their tools are granted by the server's grant. */
    private readonly servers: readonly RunningMcpServer[] = [],
    /** The run's own bridged tools (the Browser tool); only `read` ones are listed or called. */
    private readonly own: OwnTools | null = null,
  ) {
    this.ctx = { run_id: spec.run_id, work_item_id: spec.work_item_id, lease_token: spec.lease_token };
  }

  /** The run's own bridged tools that are `read`: the only ones the gate offers or runs. */
  private ownReadTools(): ToolSpec[] {
    return (this.own?.tools ?? []).filter((t) => t.capability === "read");
  }

  /** The granted tools the broker lists, read-only ones only, then the run's own read tools, as read-only. */
  list(): ToolDescriptor[] {
    const grants = this.spec.tool_grants;
    const own = this.ownReadTools().map((t) => ({ name: t.name, description: t.description, input_schema: { ...t.input_schema }, read_only: true }));
    return [...this.deps.broker.listTools(grants).filter((t) => grants.includes(t.name) && t.read_only), ...own];
  }

  async call(name: unknown, args: unknown): Promise<ToolResult> {
    const tool = typeof name === "string" ? this.list().find((t) => t.name === name) : undefined;
    if (!tool) {
      const names = [...this.spec.tool_grants, ...this.ownReadTools().map((t) => t.name)];
      const granted = names.length > 0 ? names.join(", ") : "(none)";
      return { ok: false, error_code: NOT_GRANTED, message: `tool ${JSON.stringify(name)} is not granted to this run; granted: ${granted}` };
    }
    const own = this.ownReadTools().find((t) => t.name === tool.name);
    if (own && this.own) {
      const ctx = this.own.ctx;
      return this.guarded(tool.name, async () => {
        const r = await own.run(args, ctx);
        return r.ok ? { ok: true, content: r.content } : { ok: false, error_code: "tool_error", message: r.error };
      });
    }
    return this.guarded(tool.name, () => this.deps.broker.call(this.ctx, tool.name, args));
  }

  /** The tools pack MCP server `server` listed when it started; none for a server this run was not given. */
  serverTools(server: unknown): readonly HostTool[] {
    return this.servers.find((s) => s.name === server)?.tools ?? [];
  }

  /** A call of one pack MCP server's tool: refused unless the server listed it, then the same lease, scan and cap as a broker tool. */
  async callServer(server: unknown, name: unknown, args: unknown): Promise<ToolResult> {
    const s = this.servers.find((x) => x.name === server);
    if (!s || !s.tools.some((t) => t.name === name)) {
      return { ok: false, error_code: NOT_GRANTED, message: `tool ${JSON.stringify(name)} of MCP server ${JSON.stringify(server)} is not granted to this run` };
    }
    return this.guarded(`${s.name}.${String(name)}`, () => s.call(String(name), args));
  }

  /** What every call passes after its grant check: the lease, the call, the egress scan, then the output cap. */
  private async guarded(name: string, invoke: () => Promise<ToolResult>): Promise<ToolResult> {
    // The worker aborts the run's signal when its heartbeat loses the lease; the broker also fences on the token.
    if (this.spec.signal.aborted) return { ok: false, error_code: LEASE_LOST, message: "run no longer holds its lease" };
    let result: ToolResult;
    try {
      result = await invoke();
    } catch {
      // The thrown text could hold anything the tool saw; the agent gets only that the call failed.
      return { ok: false, error_code: "tool_error", message: `${name} failed` };
    }
    // G5 on everything that goes back to the agent: the content, or the error text of a failed call.
    const scan = await this.deps.scanner.scan("tool_result", JSON.stringify(result));
    if (!scan.clean) {
      const rules = [...new Set(scan.findings.map((f) => f.rule))].join(",");
      return { ok: false, error_code: EGRESS_BLOCKED, message: `${name} result withheld: the egress scan flagged it (${rules})` };
    }
    return result.ok ? this.cap(name, result.content) : result;
  }

  /**
   * The output cap, after the egress scan: content whose text is over RESULT_CAP_BYTES is written whole to a file
   * in the run folder, and the agent gets `{ truncated, path, bytes, preview }`, the preview its first 2 KB cut on a character boundary. With
   * no run folder, `path` is null and the rest of the text is dropped.
   */
  private async cap(name: string, content: unknown): Promise<ToolResult> {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    const bytes = Buffer.from(text ?? "", "utf8");
    if (bytes.length <= RESULT_CAP_BYTES) return { ok: true, content };
    // Back off to a character's first byte, so the preview never ends in half a multibyte UTF-8 character.
    let end = RESULT_PREVIEW_BYTES;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    const preview = bytes.subarray(0, end).toString("utf8");
    const workdir = this.spec.sandbox?.workdir;
    let path: string | null = null;
    if (workdir !== undefined) {
      const dir = join(workdir, RESULT_DIR);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, ".gitignore"), "*\n");
      this.capped += 1;
      path = join(dir, `${this.spec.run_id}-${this.capped}-${name.replace(/[^A-Za-z0-9._-]/g, "_")}.txt`);
      await writeFile(path, bytes);
    }
    return { ok: true, content: { truncated: true, path, bytes: bytes.length, preview } };
  }
}

/**
 * One socket request, answered through the gate: the broker tools, or with `server` that pack MCP server's tools.
 * Anything malformed gets an error reply, never a call.
 */
export async function answerBridgeRequest(gate: ToolGate, req: unknown): Promise<HostReply> {
  const r = (typeof req === "object" && req !== null ? req : {}) as { op?: unknown; name?: unknown; args?: unknown; server?: unknown };
  const pack = r.server !== undefined;
  if (r.op === "list") {
    if (pack) return { tools: [...gate.serverTools(r.server)] };
    return { tools: gate.list().map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })) };
  }
  if (r.op === "call") return { result: await (pack ? gate.callServer(r.server, r.name, r.args) : gate.call(r.name, r.args)) };
  return { error: "unknown request" };
}

/** A request line longer than this is refused and the connection closed. */
const MAX_REQUEST_BYTES = 1024 * 1024;

/** The run's socket; `socket` is the path the bridge connects to. */
type RunningBridge = JsonLineHost;

/**
 * Opens the run's socket (`startJsonLineHost`). One JSON line in, one JSON line out, per request, on a connection
 * that stays open.
 */
export function startBridgeHost(gate: ToolGate): Promise<RunningBridge> {
  return startJsonLineHost("sf-tools-", MAX_REQUEST_BYTES, (req, conn) => {
    void answerBridgeRequest(gate, req).then(
      (reply) => conn.writable && conn.write(`${JSON.stringify(reply)}\n`),
      () => conn.writable && conn.write(`${JSON.stringify({ error: "request failed" })}\n`),
    );
  });
}

/** The MCP server name the bridge runs under; Claude Code names its tools `mcp__<server>__<tool>`. */
export const BRIDGE_SERVER = "factory_tools";

/** The MCP server name pack MCP server `name` runs under in the agent's config: its own bridge entry. */
function packServerKey(name: string): string {
  return `pack_${mcpToolName(name)}`;
}

/** The name the agent's harness gives a granted broker tool, for `--allowedTools`. */
export function harnessToolName(brokerName: string): string {
  return `mcp__${BRIDGE_SERVER}__${mcpToolName(brokerName)}`;
}

/** The name the agent's harness gives tool `tool` of pack MCP server `server`, for `--allowedTools`. */
export function packToolHarnessName(server: string, tool: string): string {
  return `mcp__${packServerKey(server)}__${mcpToolName(tool)}`;
}

/** The bridge script beside this module: `.js` under dist/, `.ts` in the source tree. */
export function bridgeScript(): string {
  const here = fileURLToPath(import.meta.url);
  return join(here, "..", `tool-bridge-mcp${extname(here)}`);
}

/**
 * The `--mcp-config` for a run: `node <bridge script> <socket>` for its broker tools, when it has any, and
 * `node <bridge script> <socket> <server>` for each pack MCP server in `servers`. No env of its own and no
 * credential: the harness starts each with its scrubbed subprocess env, and the socket path is all it is told.
 */
export function bridgeMcpConfig(
  socket: string,
  opts: { node?: string; script?: string; broker?: boolean; servers?: readonly string[] } = {},
): Record<string, unknown> {
  const entry = (...extra: string[]) => ({ type: "stdio", command: opts.node ?? process.execPath, args: [opts.script ?? bridgeScript(), socket, ...extra], env: {} });
  return {
    mcpServers: {
      ...(opts.broker === false ? {} : { [BRIDGE_SERVER]: entry() }),
      ...Object.fromEntries((opts.servers ?? []).map((name) => [packServerKey(name), entry(name)])),
    },
  };
}

/** A run's granted tools as the harness sees them: the bridges' MCP config and the tool names to allow. */
export interface BridgeArgs {
  mcpConfig: Record<string, unknown>;
  /** Granted broker tool names, then the run's own read tools (Browser); each becomes `mcp__factory_tools__<name>` in `--allowedTools`. */
  tools: readonly string[];
  /** The run's pack MCP servers' tools as the harness names them (`packToolHarnessName`), for `--allowedTools`. */
  server_tools?: readonly string[];
}

/**
 * A run with granted tools or pack MCP servers: starts each server in `cwd` (pack-mcp-client.ts), then the run's
 * socket, whose every call (from a bridge or anyone) passes the gate in this process; runs `run` with the harness
 * args, then stops the socket and the servers. A server that does not start: `fail`, naming the server only, since
 * its own error text could hold anything it saw.
 */
export async function withRunBridge<T>(
  deps: GrantedToolDeps,
  spec: GateSpec & Pick<AgentRunSpec, "mcp_servers">,
  cwd: string,
  run: (bridge: BridgeArgs) => Promise<T>,
  fail: (error: string) => T,
  /** The run's own bridged tools (ownTools); absent: none. */
  own: OwnTools | null = null,
): Promise<T> {
  const ownNames = (own?.tools ?? []).filter((t) => t.capability === "read").map((t) => t.name);
  const started: RunningMcpServer[] = [];
  try {
    for (const m of spec.mcp_servers ?? []) {
      const s = await startPackMcpServer(m, { cwd }).catch(() => null);
      if (!s) return fail(`pack MCP server ${m.name} did not start`);
      started.push(s);
    }
    const bridge = await startBridgeHost(new ToolGate(deps, spec, started, own));
    try {
      return await run({
        mcpConfig: bridgeMcpConfig(bridge.socket, { broker: spec.tool_grants.length + ownNames.length > 0, servers: started.map((s) => s.name) }),
        tools: [...spec.tool_grants, ...ownNames],
        server_tools: started.flatMap((s) => s.tools.map((t) => packToolHarnessName(s.name, t.name))),
      });
    } finally {
      await bridge.close();
    }
  } finally {
    await Promise.all(started.map((s) => s.close()));
  }
}
