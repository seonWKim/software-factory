import { access, constants, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_STOP_CHECK_MS_DEFAULT, STALL_DEFAULTS, readOnlyOverlaps } from "../../core/config.js";
import { FORBIDDEN_ENV, guardPolicy } from "../../shared/tools/policy.js";
import { toolchainEnvKeyRefusal } from "../../shared/tools/policy.js";
import { type AgentRunResult, type AgentRunSpec, type AgentRunner, SESSION_ROLES, toolsNotExposedMessage } from "../../shared/agent-runner.js";
import type { Sandbox } from "../../shared/sandbox.js";
import { type SecretStore, secretName } from "../../shared/secret-store.js";
import { GATE_HOOKS_DIR, type RunningGateHooks, startGateHooks } from "./gate-hooks.js"; import { stopTimeoutDetail } from "./gate-hooks-answer.js"; import type { After } from "./gate-hooks-deadline.js";
import { type CheckoutDenial, checkoutDenial } from "./os-sandbox.js";
import { copyToolchainSeeds } from "./toolchain-seeds.js"; import { listRunFiles, removeRunFiles } from "./run-files.js"; import { inputArgs } from "./image-input.js"; import { stdinFor } from "./prompt-file.js"; import { contextFeed, withOutputCaps } from "./context-feed.js";
import { type BridgeArgs, type GrantedToolDeps, bridgedTools, harnessToolName, harnessTools, ownTools, withRunBridge } from "./tool-bridge.js";

interface ClaudeCodeRunnerOptions {
  sandbox: Sandbox;
  secrets: SecretStore;
  /** CLAUDE_CONFIG_DIR for agent runs: keeps the operator's ~/.claude (settings, hooks, memory) out of agents. */
  claudeConfigDir: string;
  /** Per-run throwaway HOME, so ~/.ssh, ~/.gitconfig, ~/.config/gh are not where the agent looks. */
  homesDir: string;
  models: { cheap: string; standard: string; strong: string };
  claudeBin?: string;
  /** Wall clock for reading a rate-limit reset time. Absent: the system clock. */
  now?: () => Date;
  /** The broker and scanner granted tools go through (architecture §5). Absent: the runner exposes no tools and refuses a run with grants. */
  tools?: GrantedToolDeps;
  /** The owner's live checkout (`repo.path`), denied to agents but for the run's own folders (`checkoutDenial`). Absent: not denied. */
  checkout?: string;
}

/** The harness credential: the one secret the agent process holds (architecture §5). */
interface HarnessCredential { name: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY"; value: string }

/**
 * The per-run toolchain homes (design 05-sandbox.md, issue #334): with a `toolchain` block, each tool's home is `<TMPDIR>/toolchain/<name>`, which the agent
 * may write, never a shared cache; a `toolchain.env` entry may point one elsewhere. Gradle's starts with a copy of the warmed wrapper (`copyToolchainSeeds`).
 */
export const TOOLCHAIN_HOMES: Readonly<Record<string, string>> = { npm_config_cache: "npm", CARGO_HOME: "cargo", PIP_CACHE_DIR: "pip", GRADLE_USER_HOME: "gradle" };

/**
 * G1: the agent's whole environment, built from scratch. Nothing is inherited from the worker. With
 * `toolchain_env` (a `toolchain` block): the per-run toolchain homes, then its entries, each key checked again
 * here; the fixed entries below always win. Without it: exactly the environment before the block existed.
 */
export function buildAgentEnv(
  spec: Pick<AgentRunSpec, "env_allowlist" | "toolchain_env">,
  credential: HarnessCredential,
  paths: { home: string; claudeConfigDir: string; path: string },
): Record<string, string> {
  for (const key of Object.keys(spec.env_allowlist)) {
    if (FORBIDDEN_ENV.test(key)) throw new Error(`env_allowlist may not contain ${key} (G1)`);
  }
  const tmp = join(paths.home, "tmp");
  const toolchain = spec.toolchain_env;
  for (const key of Object.keys(toolchain ?? {})) {
    const refusal = toolchainEnvKeyRefusal(key);
    if (refusal) throw new Error(refusal);
  }
  const homes = Object.fromEntries(Object.entries(TOOLCHAIN_HOMES).map(([k, dir]) => [k, join(tmp, "toolchain", dir)]));
  return {
    ...(toolchain ? { ...homes, ...toolchain } : {}),
    ...spec.env_allowlist,
    PATH: paths.path,
    HOME: paths.home,
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    TERM: "dumb",
    CLAUDE_CONFIG_DIR: paths.claudeConfigDir,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    DISABLE_AUTOUPDATER: "1",
    // No global/system git config: no credential helper, so the agent cannot push on its own (G2).
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    [credential.name]: credential.value,
  };
}

/** Absolute path → Claude Code permission-rule path (`//` prefix = filesystem root). */
function rulePath(p: string): string {
  return p.startsWith("/") ? `/${p}` : p;
}

/**
 * Deny rules only the harness can enforce: the shared tools' guard covers file paths and `.env` files, but
 * Bash checks no commands and the shared module has no web tools, so these stay with this runner.
 */
const HARNESS_ONLY_DENY: readonly string[] = [
  "Bash(gh:*)", "Bash(security:*)", "Bash(git push:*)", "Bash(git credential:*)", "Bash(printenv:*)", "Bash(env)",
  "Bash(mysql:*)", "Bash(mysqldump:*)", "Bash(mysqladmin:*)", "WebFetch", "WebSearch",
];

/**
 * The shared guard's `.env` rule (src/worker/tools/guard.ts) as Claude Code permission rules: `.env` and every
 * `.env.*` name except `.env.example`. Deny beats allow in Claude Code, so the exception has to be left out of
 * the deny globs. Claude Code matches them with the `ignore` package (2.1.316, case-insensitive), which has no
 * negated character class (`[!x]` and `[^x]` match `!`/`^` literally) but passes `[a-z]` ranges to the regex:
 *  - `.env.` plus a suffix of 0 to 6 characters, or of 8 or more;
 *  - a 7-character suffix (the length of `example`) that differs from `example` at position i: one glob per
 *    position, with a class of every character but that letter (both cases), `/` and control characters.
 * Left out: only `example` and its case variants (the same name to a case-insensitive matcher), and 7-character
 * suffixes holding a control character. The shared guard refuses all but the exact name `.env.example`.
 */
const allCharsBut = (letter: string): string => {
  const skip = [...new Set([0x2f, letter.toLowerCase().charCodeAt(0), letter.toUpperCase().charCodeAt(0)])].sort((a, b) => a - b);
  let cls = "";
  let from = 0x20;
  for (const code of skip) {
    if (from <= code - 1) cls += `${String.fromCharCode(from)}-${String.fromCharCode(code - 1)}`;
    from = code + 1;
  }
  return `[${cls}${String.fromCharCode(from)}-￿]`;
};
const ENV_EXAMPLE_SUFFIX = "example";
const ENV_FILE_GLOBS: readonly string[] = [
  ".env",
  ...[0, 1, 2, 3, 4, 5, 6].map((n) => `.env.${"?".repeat(n)}`),
  `.env.${"?".repeat(8)}*`,
  ...[...ENV_EXAMPLE_SUFFIX].map((c, i) => `.env.${"?".repeat(i)}${allCharsBut(c)}${"?".repeat(ENV_EXAMPLE_SUFFIX.length - 1 - i)}`),
];
export const ENV_FILE_DENY: readonly string[] = ["Read", "Edit"].flatMap((tool) => ENV_FILE_GLOBS.map((g) => `${tool}(**/${g})`));

/** The native tools whose writes are path-scoped: Claude Code's `Edit(...)` rules cover both Edit and Write. */
const PATH_SCOPED_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write"]);

/**
 * G1 (subprocess scrub), G3 (OS sandbox denyRead), G4 (permission deny rules), and the write allow rules (design
 * §5 Sandbox): native Write and Edit only under the run folder (`workdir`), `writable_paths` (the roots `guardPolicy`
 * gives the shared tools) and `tmp` (the run's TMPDIR), one `Edit(//<root>/**)` rule each (they cover Write too). In
 * `-p` mode a call no rule allows is refused, so a Write elsewhere (the live checkout included) never runs.
 *
 * Read-only folders (`readable_paths`: caches and read-only inputs, design 05-sandbox.md): in `allowRead` (the OS read
 * allow list), `denyWrite` and an `Edit(//<cache>/**)` deny rule. `checkout`: its folder in `denyRead`, its carve-outs
 * in `allowRead`, its other entries in `Read` deny rules. A cache or carve-out that overlaps a `deny_paths` entry is
 * dropped (startup already refuses a cache), so `allowRead` never reopens a denied folder.
 *
 * Network: `allowLocalBinding` lets sandboxed commands bind and connect on localhost only, so tests that start a
 * local server (`listen 127.0.0.1:0`) run. No `allowedDomains` entry is added, so every other host stays denied
 * (in `-p` mode nobody can approve one). `npm_config_update_notifier=false` stops npm's own update check, which
 * otherwise asks registry.npmjs.org on every npm and npx call and is denied (docs/plugins/agent-runner.md).
 */
export function buildHarnessSettings(
  spec: Pick<AgentRunSpec, "deny_paths" | "writable_paths" | "readable_paths">,
  workdir?: string,
  tmp: readonly string[] = [],
  checkout?: CheckoutDenial | null,
): Record<string, unknown> {
  const policy = guardPolicy({
    workdir: workdir ?? "/", deny_paths: spec.deny_paths, writable_paths: spec.writable_paths, readable_paths: spec.readable_paths ?? [], env_allowlist: {},
  });
  const writeRoots = [...(workdir === undefined ? [] : [policy.workdir]), ...policy.writable_paths, ...tmp];
  const caches = policy.readable_paths.filter((c) => readOnlyOverlaps([c], policy.deny_paths).length === 0);
  const open = [...caches, ...(checkout?.carve_outs ?? []).filter((c) => readOnlyOverlaps([c], policy.deny_paths).length === 0)];
  const readDeny = (p: string) => [`Read(${rulePath(p)})`, `Read(${rulePath(p)}/**)`];
  return {
    ...withOutputCaps({ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", npm_config_update_notifier: "false" }), // design 04-agents, context budget
    permissions: {
      allow: writeRoots.map((r) => `Edit(${rulePath(r)}/**)`),
      deny: [
        ...[...policy.deny_paths, ...(checkout?.read_denies ?? [])].flatMap(readDeny),
        ...caches.map((c) => `Edit(${rulePath(c)}/**)`),
        ...ENV_FILE_DENY,
        ...HARNESS_ONLY_DENY,
      ],
    },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyRead: [...policy.deny_paths, ...(checkout ? [checkout.checkout] : [])],
        allowWrite: [...policy.writable_paths],
        ...(open.length > 0 ? { allowRead: open } : {}),
        ...(caches.length > 0 ? { denyWrite: [...caches] } : {}),
      },
      network: { allowLocalBinding: true },
      credentials: { envVars: [{ name: "GITHUB_TOKEN", mode: "deny" }, { name: "GH_TOKEN", mode: "deny" }] },
    },
  };
}

/** A session id as Claude Code makes and accepts them. Nothing else reaches an argument or a file path. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Session persistence (design §5 Pause): kept for implement, review and resolve runs that name a session
 * (`--session-id`, or `--resume` to continue a stored one on this host); off for every other call.
 */
function sessionArgs(spec: Pick<AgentRunSpec, "role" | "session">): string[] {
  const s = spec.session;
  if (!s || !SESSION_ROLES.includes(spec.role) || !SESSION_ID.test(s.id)) return ["--no-session-persistence"];
  return s.resume ? ["--resume", s.id] : ["--session-id", s.id];
}

/**
 * Builds the `claude -p` argument list. `tmp`: the run's temp folders, writable by Write and Edit (a rule only when
 * the spec offers one of them). `hooks`: the gate hooks' settings block, for the steps that get them. Exported for tests.
 */
export function buildClaudeArgs(
  spec: AgentRunSpec,
  model: string,
  bin = "claude",
  bridge?: BridgeArgs,
  tmp: readonly string[] = [],
  hooks?: Record<string, unknown>,
  checkout?: CheckoutDenial | null,
): string[] {
  // Exactly the spec's tools, in its order: the runner adds none. Granted broker tools and Browser come only through the bridge.
  // Write and Edit are offered but allowed only by the settings' path-scoped rules, never as bare names.
  const tools = harnessTools(spec.tools).map((t) => t.name).join(",");
  const writes = spec.tools.some((t) => PATH_SCOPED_TOOLS.has(t.name));
  const allowed = [
    ...harnessTools(spec.tools).map((t) => t.name).filter((n) => !PATH_SCOPED_TOOLS.has(n)),
    ...(bridge?.tools ?? []).map(harnessToolName),
    ...(bridge?.server_tools ?? []),
  ].join(",");
  return [
    bin,
    "-p",
    // Streamed events (one JSON object per line) so the runner sees progress during the run (stall detection,
    // design §5 Restarts); `--verbose` is required for stream-json in print mode. The last `result` event is
    // the same object `--output-format json` prints.
    "--output-format", "stream-json", ...inputArgs(spec), // images (design 02-attachments): one stream-json message on stdin
    "--verbose",
    "--settings", JSON.stringify({ ...buildHarnessSettings(spec, spec.sandbox?.workdir, writes ? tmp : [], checkout), ...(hooks ? { hooks } : {}) }),
    "--setting-sources", "project",
    "--strict-mcp-config",
    // The run's only MCP servers, when it has granted tools or pack MCP servers: bridges to the worker side (tool-bridge.ts).
    ...(bridge ? ["--mcp-config", JSON.stringify(bridge.mcpConfig)] : []),
    ...sessionArgs(spec),
    // Permission mode stays default: with the env scrub on, Claude Code forces it anyway. In -p mode,
    // anything outside --allowedTools is denied (no one can answer a prompt).
    "--tools", tools,
    ...(allowed ? ["--allowedTools", allowed] : []),
    "--model", model,
    "--append-system-prompt", spec.system_prompt,
    ...(spec.output_schema ? ["--json-schema", JSON.stringify(spec.output_schema)] : []),
  ];
}

/** The subscription token, else the API key. None: an error with code `setup_missing` (policy isSetupMissing), which the worker requeues (design §5 Restarts). */
export async function harnessCredential(secrets: SecretStore): Promise<HarnessCredential> {
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const) {
    const secret = await secrets.get(secretName(name));
    if (secret) return { name, value: secret.reveal() };
  }
  const missing = "no model credential in the secret file (docs/setup.md §3): one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (run: npm run setup)";
  throw Object.assign(new Error(missing), { code: "setup_missing" });
}

export class ClaudeCodeRunner implements AgentRunner {
  constructor(private readonly opts: ClaudeCodeRunnerOptions) {}

  /** Its PreToolUse gate hook runs the on_tool_call pack checks (`GateHooks.on_tool_call`, issue #494). */
  readonly supports_tool_hooks = true;

  /** Exposes granted tools when it was given the broker and scanner they go through. */
  get exposes_tools(): boolean {
    return this.opts.tools !== undefined;
  }

  /** Runs pack MCP servers when it exposes tools: their results pass the same gate. */
  get runs_mcp_servers(): boolean {
    return this.exposes_tools;
  }

  async run(spec: AgentRunSpec): Promise<AgentRunResult> {
    const servers = spec.mcp_servers ?? [];
    if (spec.tool_grants.length === 0 && servers.length === 0 && bridgedTools(spec.tools).length === 0) return this.runWith(spec);
    const fail = (error: string): AgentRunResult => ({ status: "failed", output: null, transcript: "", usage: NO_USAGE, error });
    if (!this.opts.tools) return fail(toolsNotExposedMessage([...spec.tool_grants, ...servers.map((m) => `pack:mcp_server:${m.name}`), ...bridgedTools(spec.tools).map((t) => t.name)]));
    // The guarded route for pack MCP servers (design 11-packs, issue #596): each starts here, in the worker, in the
    // run's home with an empty env, never by the harness. The agent's --mcp-config names only bridges back to this
    // process, one per server, so each result passes the gate's egress scan and output cap like a broker tool's.
    // A server that names a credential, or is not stdio, never reaches here: the grant check refused it as
    // not_started. Started servers and the socket are stopped when the run ends, however it ends.
    // The run's home is the server's working folder: a per-run folder on the worker host, never the owner's checkout.
    const home = join(this.opts.homesDir, spec.run_id);
    await mkdir(home, { recursive: true });
    return withRunBridge(this.opts.tools, spec, home, (bridge) => this.runWith(spec, bridge), fail, ownTools(spec, this.opts.sandbox)); // Browser too (design 05-browser)
  }

  /**
   * The gate hooks (design §4, issue #302), for an implement step the worker gave them to: the hook folder in the
   * harness config dir for the call, then the blocks and the Stop checks' test selection lines it recorded on the result. Every other step runs as before.
   */
  private async runWith(spec: AgentRunSpec, bridge?: BridgeArgs): Promise<AgentRunResult> {
    await mkdir(this.opts.claudeConfigDir, { recursive: true });
    const g = spec.gate_hooks;
    if (!g || !GATE_HOOK_ROLES.includes(spec.role)) return this.runClaude(spec, bridge);
    // Advisory: a host that cannot start (no folder, no socket) runs the step without hooks; the worker's gates decide.
    // Each Stop check runs under the spec's stop_check_ms: the live `agent_stop_check_ms` the worker read when this
    // run started, so a changed setting reaches the next run with no restart. A spec without it gets the setting's
    // default (design §4 Pre-push gates).
    const hooks = await startGateHooks({
      dir: join(this.opts.claudeConfigDir, GATE_HOOKS_DIR, spec.run_id),
      spec: { ...spec, gate_hooks: g, stop_check_ms: spec.stop_check_ms ?? AGENT_STOP_CHECK_MS_DEFAULT },
      sandbox: this.opts.sandbox,
      after,
      ...(this.opts.tools ? { scanner: this.opts.tools.scanner } : {}),
    }).catch(() => null);
    if (!hooks) return this.runClaude(spec, bridge);
    try {
      const result = await this.runClaude(spec, bridge, hooks);
      const [blocks, selections] = [await hooks.blocks(), hooks.selections()];
      return { ...result, ...(blocks.length > 0 ? { gate_blocks: blocks } : {}), ...(selections.length > 0 ? { stop_selections: selections } : {}) };
    } finally {
      await hooks.close();
    }
  }

  private async runClaude(spec: AgentRunSpec, bridge?: BridgeArgs, hooks?: RunningGateHooks): Promise<AgentRunResult> {
    const home = join(this.opts.homesDir, spec.run_id);
    // The run's TMPDIR (buildAgentEnv): the one folder outside the run folder Write and Edit may also use.
    const tmp = join(home, "tmp");
    await mkdir(tmp, { recursive: true });
    await copyToolchainSeeds(spec.toolchain_seeds ?? [], join(tmp, "toolchain", TOOLCHAIN_HOMES.GRADLE_USER_HOME!, "wrapper", "dists"), spec.deny_paths);
    const { checkout, claudeConfigDir, homesDir } = this.opts; // Read rules leave all run homes; the OS only this run's
    const workdir = spec.sandbox?.workdir;
    const denial = checkout && workdir ? await checkoutDenial(checkout, [workdir, home, claudeConfigDir], [homesDir]) : null;

    const env = buildAgentEnv(spec, await harnessCredential(this.opts.secrets), {
      home,
      claudeConfigDir: this.opts.claudeConfigDir,
      path: process.env.PATH ?? "/usr/bin:/bin",
    });
    const model = this.opts.models[spec.model_class];
    const stallMs = spec.stall_ms ?? STALL_DEFAULTS.stall_ms;
    const firstOutputMs = spec.first_output_ms ?? DEFAULT_FIRST_OUTPUT_MS;
    const watch = new StallWatch(stallMs, firstOutputMs, hooks ? () => hooks.checking() : undefined, spec.on_output);
    let result: Awaited<ReturnType<Sandbox["exec"]>>, soFar = ""; const context = contextFeed(spec.on_context); // soFar: the live transcript (spec.live); context: each call's context (spec.on_context)
    try {
      result = await this.opts.sandbox.exec(spec.sandbox, buildClaudeArgs(spec, model, this.opts.claudeBin, bridge, [tmp], hooks?.settings, denial), {
        env: { ...env, ...FOREGROUND_ENV },
        stdin: await stdinFor(spec, tmp), // a prompt over the CLI's stdin cap goes in a file (prompt-file.ts)
        // A backstop: the hooks' deadline ends the run first; a Stop check past its limit fails it (maxCheckMs: hookLimits).
        timeout_ms: spec.timeout_ms + (hooks?.maxCheckMs ?? 0),
        signal: AbortSignal.any([spec.signal, watch.signal, ...(hooks ? [hooks.deadline] : [])]),
        onStdout: (chunk) => { watch.feed(chunk); context?.(chunk); if (spec.live) spec.live((soFar += chunk)); },
      });
    } finally {
      watch.stop();
    }

    // Usage is read whenever stdout holds the CLI's result event, also on timeout, stall and abort. A killed run
    // prints none: then the per-message usage its stream reported before the kill (design §5 Restarts).
    const parsed = parseJsonResult(result.stdout);
    const stream = streamFacts(result.stdout, new Set(spec.tools.filter((t) => t.capability !== "read").map((t) => t.name)));
    const usage = parsed ? usageOf(parsed) : stream.usage;
    const did_work = stream.did_work;
    if (spec.signal.aborted) return { status: "aborted", output: null, transcript: result.stdout, usage, did_work };
    const stopTimeout = hooks?.stopTimeout();
    if (stopTimeout) return { status: "failed", output: null, transcript: result.stdout, usage, error: stopTimeoutDetail(stopTimeout), did_work };
    if (watch.stalled) {
      const error = watch.stalled === "first_output"
        ? `no model output within first_output_ms (${firstOutputMs} ms)`
        : `no model output for stall_ms (${stallMs} ms) with no tool call open`;
      return { status: "stalled", output: null, transcript: result.stdout, usage, error, did_work };
    }
    if (result.timed_out || hooks?.deadline.aborted) return { status: "timed_out", output: null, transcript: result.stdout, usage, did_work };
    if (parsed === null) {
      return { status: "failed", output: null, transcript: result.stdout + result.stderr, usage, error: `claude exited ${result.exit_code} without JSON output`, did_work };
    }

    if (parsed.api_error_status === 429) {
      const text = typeof parsed.result === "string" ? parsed.result : "";
      const reset_at = parseRateLimitReset(text, (this.opts.now ?? (() => new Date()))());
      // The CLI's own text names when the limit resets (design §5 Restarts): kept, capped, for the failure detail.
      const error = text.trim().slice(0, RATE_LIMIT_DETAIL_CHARS) || "rate_limited";
      return { status: "rate_limited", output: null, transcript: result.stdout, usage, error, did_work, ...(reset_at ? { reset_at } : {}) };
    }
    if (parsed.is_error || result.exit_code !== 0) {
      return { status: "failed", output: null, transcript: result.stdout, usage, error: parsed.subtype ?? "error", did_work };
    }
    return { status: "completed", output: parsed.structured_output ?? parsed.result, transcript: result.stdout, usage, did_work };
  }

  /** The run homes and gate hook folders on this host (./run-files.ts), and their removal. */
  listRunFiles = () => listRunFiles(this.opts); removeRunFiles = (run_id: string) => removeRunFiles(this.opts, run_id);
  /** A stored session is `<CLAUDE_CONFIG_DIR>/projects/<folder key>/<id>.jsonl`; readable means resumable. */
  async hasSession(id: string): Promise<boolean> {
    for (const file of await this.sessionFiles(id)) {
      if (await access(file, constants.R_OK).then(() => true, () => false)) return true;
    }
    return false;
  }

  /** The session's transcript file and its side folder (`<id>/`), in every project folder. */
  async removeSession(id: string): Promise<void> {
    for (const file of await this.sessionFiles(id)) {
      await rm(file, { force: true });
      await rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
    }
  }

  private async sessionFiles(id: string): Promise<string[]> {
    if (!SESSION_ID.test(id)) return [];
    const projects = join(this.opts.claudeConfigDir, "projects");
    const dirs = await readdir(projects, { withFileTypes: true }).catch(() => []);
    return dirs.filter((d) => d.isDirectory()).map((d) => join(projects, d.name, `${id}.jsonl`));
  }
}

/** The roles that get gate hooks when the spec has them: the worker gives them to the implement main and fix steps only. */
const GATE_HOOK_ROLES: readonly AgentRunSpec["role"][] = ["implement"];

const NO_USAGE: AgentRunResult["usage"] = { input_tokens: 0, output_tokens: 0, cost_usd: null };

interface ClaudeJsonResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  /** Per-model usage, keyed by model name. */
  modelUsage?: Record<string, { costUSD?: number; outputTokens?: number } | null>;
  /** HTTP status of the API error that ended the run; 429 is a usage or rate limit. */
  api_error_status?: number | null;
}

/** One JSON object, or null when `text` is not one. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The CLI's result object on stdout, or null when stdout holds none: the last `result` event of the stream
 * (stream-json, one event per line), else stdout as one JSON object (the older `--output-format json`).
 */
export function parseJsonResult(stdout: string): ClaudeJsonResult | null {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    const event = parseObject(line);
    if (event?.type === "result") return event as ClaudeJsonResult;
  }
  return parseObject(stdout) as ClaudeJsonResult | null;
}

/** The longest part of the CLI's rate-limit text a rate_limited result keeps as its error. */
const RATE_LIMIT_DETAIL_CHARS = 500;

/** The first-output limit when the spec gives none (design §5 Restarts; `first_output_ms`, issue #215). */
const DEFAULT_FIRST_OUTPUT_MS = 180_000;

/**
 * Stall detection over the CLI's streamed events (design §5 Restarts). Only model output restarts the clock:
 * an `assistant` event, a `thinking_tokens` system event (the model thinking), or a `tool_result` block. Other
 * system events (init, API retries) print before the model answers and are not activity (issue #215). Before the first model output the clock is the shorter of
 * `firstOutputMs` and `stallMs`, counted from the start; after it, `stallMs` from the last model output. Tool
 * calls are tracked from the events (`tool_use` blocks open one, `tool_result` blocks close it): while any is
 * open the clock does not run, since a test run in Bash can be silent for minutes. A running background task
 * counts as an open tool call (the 2026-11-19 resolve stalls: a check started with `run_in_background` returns its
 * tool call at once, then the model waits idle for the task): a `task_started` system event opens one, its
 * `task_notification` or a `task_updated` to an end status closes it, and a `background_tasks_changed` event sets the
 * list; a closed task restarts the clock, as a tool result does. Nor does the clock run while `held` (a gate Stop
 * check running its commands); the run timeout bounds tool calls and tasks, the Stop check's own limit bounds a check.
 * Out of time: `signal` aborts, `stalled` says why. `onModel` hears each model output, with the newest tool it started.
 */
class StallWatch {
  private readonly ctl = new AbortController();
  private cancel = (): void => {};
  private readonly open = new Set<string>();
  private readonly tasks = new Set<string>();
  private partial = "";
  private done = false;
  private seenModel = false; private tool: string | undefined; // tool: the newest tool call this chunk started, for onModel
  stalled: false | "first_output" | "silence" = false;

  constructor(private readonly ms: number, private readonly firstOutputMs: number, private readonly held = () => false, private readonly onModel?: (tool?: string) => void) {
    this.arm();
  }

  get signal(): AbortSignal {
    return this.ctl.signal;
  }

  feed(chunk: string): void {
    if (this.done) return;
    const lines = (this.partial + chunk).split("\n");
    this.partial = lines.pop() ?? "";
    // A line longer than any event we care about is not kept whole: only its tool blocks matter, and an event
    // that large is mostly a tool result's content.
    if (this.partial.length > PARTIAL_LIMIT) this.partial = "";
    let model = false; this.tool = undefined;
    for (const line of lines) if (this.track(line)) model = true;
    if (!model) return;
    this.seenModel = true; this.onModel?.(this.tool); // onModel: the run's last output and progress time (design 05-restarts)
    this.arm();
  }

  stop(): void {
    this.done = true;
    this.cancel();
  }

  /** Tracks the line's tool blocks and background tasks; true when it is model output or ends a call or task. */
  private track(line: string): boolean {
    const event = line.trim().startsWith("{") ? parseObject(line) : null;
    if (!event) return false;
    if (event.type === "system" && this.trackTask(event)) return true;
    // A thinking-tokens event is the model working before it writes anything: activity, like an assistant event.
    let model = event.type === "assistant" || (event.type === "system" && event.subtype === "thinking_tokens");
    const message = event.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) return model;
    for (const block of message.content as { type?: unknown; id?: unknown; name?: unknown; tool_use_id?: unknown }[]) {
      if (block?.type === "tool_use") { if (typeof block.id === "string") this.open.add(block.id); if (typeof block.name === "string") this.tool = block.name; }
      if (block?.type === "tool_result") {
        model = true;
        if (typeof block.tool_use_id === "string") this.open.delete(block.tool_use_id);
      }
    }
    return model;
  }

  /** Tracks a background task system event; true when it ended one (the clock restarts, as for a tool result). */
  private trackTask(event: Record<string, unknown>): boolean {
    const before = this.tasks.size;
    const id = typeof event.task_id === "string" ? event.task_id : "";
    // The status sits on the event or, in some CLI versions, on its `patch`.
    const status = String(event.status ?? (event.patch as { status?: unknown } | undefined)?.status);
    if (event.subtype === "task_started") this.tasks.add(id);
    else if (event.subtype === "task_notification") this.tasks.delete(id);
    else if (event.subtype === "task_updated" && TASK_END.has(status)) this.tasks.delete(id);
    else if (event.subtype === "background_tasks_changed" && Array.isArray(event.tasks)) {
      this.tasks.clear();
      for (const [i, t] of (event.tasks as { id?: unknown; task_id?: unknown }[]).entries()) this.tasks.add(String(t?.task_id ?? t?.id ?? `#${i}`));
    } else return false;
    if (this.tasks.size > before) this.arm();
    return this.tasks.size < before;
  }

  /** Restarts the clock when no tool call or background task is open; stops it while one is. */
  private arm(): void {
    this.cancel();
    if (this.done || this.open.size > 0 || this.tasks.size > 0) return;
    const first = !this.seenModel && this.firstOutputMs <= this.ms;
    this.cancel = after(first ? this.firstOutputMs : this.ms, () => {
      if (this.held()) return this.arm();
      this.stalled = first ? "first_output" : "silence";
      this.ctl.abort();
    });
  }
}

/** Turns off the CLI's background tasks for every run, so a check runs as an open tool call (design §5 Restarts). */
const FOREGROUND_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };

/** The `task_updated` statuses that end a background task. */
const TASK_END: ReadonlySet<string> = new Set(["completed", "failed", "killed", "stopped"]);

/** The runner's one timer, also the gate hooks' (the Stop check's limit, the run deadline): returns its cancel. */
const after: After = (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); };

/** Characters of an unfinished stdout line kept for tool tracking. */
const PARTIAL_LIMIT = 4 * 1024 * 1024;

const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0);

/**
 * Usage from the CLI's JSON result (design §6 Measurement): the four token counts, `total_cost_usd` (null when
 * absent), and the model. Several models in `modelUsage` (the CLI uses a small model for side tasks): the one
 * that cost the most, then the one that wrote the most output. No JSON: zeros and nulls.
 */
function usageOf(parsed: ClaudeJsonResult | null): Required<AgentRunResult["usage"]> {
  const u = parsed?.usage;
  const cost = parsed?.total_cost_usd;
  const models = Object.entries(parsed?.modelUsage ?? {});
  models.sort(([, a], [, b]) => count(b?.costUSD) - count(a?.costUSD) || count(b?.outputTokens) - count(a?.outputTokens));
  return {
    input_tokens: count(u?.input_tokens),
    output_tokens: count(u?.output_tokens),
    cache_read_tokens: count(u?.cache_read_input_tokens),
    cache_write_tokens: count(u?.cache_creation_input_tokens),
    cost_usd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    model: models[0]?.[0] ?? null,
  };
}

/**
 * What the stream says without a result event (design §5 Restarts): the usage of every `assistant` message,
 * counted once per message id (the CLI prints one event per content block, each with its message's usage; the
 * last one seen counts), with a null cost and the model that wrote the most output; and whether any `tool_use`
 * block named a write-capable tool (`writeTools`).
 */
function streamFacts(stdout: string, writeTools: ReadonlySet<string>): { usage: Required<AgentRunResult["usage"]>; did_work: boolean } {
  const messages = new Map<string, { usage: ClaudeJsonResult["usage"]; model: string | null }>();
  let did_work = false;
  for (const line of stdout.split("\n")) {
    // Cheap skip: only assistant events carry message usage and tool calls.
    if (!line.includes('"assistant"')) continue;
    const event = parseObject(line.trim());
    if (event?.type !== "assistant") continue;
    const message = event.message as { id?: unknown; model?: unknown; usage?: ClaudeJsonResult["usage"]; content?: unknown } | undefined;
    if (typeof message?.id === "string" && message.usage) {
      messages.set(message.id, { usage: message.usage, model: typeof message.model === "string" ? message.model : null });
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content as { type?: unknown; name?: unknown }[]) {
      if (block?.type === "tool_use" && typeof block.name === "string" && writeTools.has(block.name)) did_work = true;
    }
  }
  const usage = { ...NO_USAGE, cache_read_tokens: 0, cache_write_tokens: 0, model: null as string | null };
  const output = new Map<string, number>();
  for (const { usage: u, model } of messages.values()) {
    usage.input_tokens += count(u?.input_tokens);
    usage.output_tokens += count(u?.output_tokens);
    usage.cache_read_tokens += count(u?.cache_read_input_tokens);
    usage.cache_write_tokens += count(u?.cache_creation_input_tokens);
    if (model) output.set(model, (output.get(model) ?? 0) + count(u?.output_tokens));
  }
  usage.model = [...output].sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
  return { usage, did_work };
}

/**
 * The reset time in a Claude usage-limit message, as ISO-8601 UTC, or null if the text has none we can read.
 * Two forms: an epoch suffix (`...limit reached|1762000200`, seconds or ms), and a wall-clock time
 * (`resets 12:10pm`, optionally `(Area/City)`), read as its next occurrence after `now` in that zone (host zone when none is given). Exported for tests.
 */
export function parseRateLimitReset(text: string, now: Date): string | null {
  const epoch = text.match(/\|\s*(\d{10}|\d{13})\b/);
  if (epoch) {
    const n = Number(epoch[1]);
    return new Date(epoch[1]!.length === 13 ? n : n * 1000).toISOString();
  }
  const m = text.match(/resets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase();
  if (minute > 59 || (ampm ? hour < 1 || hour > 12 : hour > 23)) return null;
  if (ampm) hour = (hour % 12) + (ampm === "pm" ? 12 : 0);
  let wall: { h: number; m: number; s: number };
  try {
    const opts = { timeZone: m[4]?.trim(), hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const;
    const parts = new Intl.DateTimeFormat("en-US", opts).formatToParts(now);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    wall = { h: get("hour"), m: get("minute"), s: get("second") };
  } catch {
    return null; // unknown time zone
  }
  const nowMin = wall.h * 60 + wall.m;
  let ahead = (hour * 60 + minute - nowMin + 1440) % 1440;
  if (ahead === 0 && (wall.s > 0 || now.getUTCMilliseconds() > 0)) ahead = 1440;
  const start = now.getTime() - wall.s * 1000 - now.getUTCMilliseconds();
  return new Date(start + ahead * 60_000).toISOString();
}
