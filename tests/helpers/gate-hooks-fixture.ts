import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunKind } from "../../src/shared/types.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import { ClaudeCodeRunner } from "../../src/impl/runner/claude-code-runner.js";
import { GATE_HOOKS_DIR } from "../../src/impl/runner/gate-hooks.js";
import { gateAnswerer } from "../../src/impl/runner/gate-hooks-answer.js";
import type { AgentRunResult, AgentRunSpec, GateHooks } from "../../src/shared/agent-runner.js";
import agentStopCheck from "../../src/worker/settings/agent-stop-check-ms.setting.js";
import { BIN, GateSandbox, type Agent, type Hooks } from "./gate-hooks-sandbox.js";
import type { SecretName, SecretStore } from "../../src/shared/secret-store.js";

// The gate hooks (design §4 Pre-push gates, issue #302): a fake `claude` reads the --settings the runner passes and
// runs the hook commands it finds there, as Claude Code would, against a fake git and fake check commands.

// Secret values are built at runtime from parts, never written whole.
export const TOKEN = ["oauth", "-", "z".repeat(24)].join("");
export const OTHER = ["other", "-", "q".repeat(20)].join("");
export const secrets: SecretStore = {
  get: async (n: SecretName) => (String(n) === "CLAUDE_CODE_OAUTH_TOKEN" ? { name: n, reveal: () => TOKEN } as never : null),
  valuesForScan: async () => [TOKEN, OTHER],
};
export const scanner = new PatternEgressScanner(() => secrets.valuesForScan());
/** Whether this host lets a test listen on a Unix socket (some sandboxes refuse it): the hook script needs one. */
export const canListen = await new Promise<boolean>((resolve) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-listen-"));
  const server = createServer();
  const done = (ok: boolean) => {
    rmSync(dir, { recursive: true, force: true });
    resolve(ok);
  };
  server.once("error", () => done(false));
  server.listen(join(dir, "s"), () => server.close(() => done(true)));
});

/**
 * How a test drives the hooks: `hooks` runs the real runner, whose fake claude runs the hook commands from
 * --settings (needs a Unix socket); `direct` asks the same answerer the hook host uses, with no socket.
 */
export const MODES = canListen ? (["hooks", "direct"] as const) : (["direct"] as const);
type Mode = (typeof MODES)[number];

export const GATES: GateHooks = {
  allowed_paths: ["src/a.ts", "docs/"],
  start_sha: "start",
  base_sha: "base",
  limits: { max_diff_lines: 100, max_diff_files: 5 },
  check_commands: [["npm", "run", "typecheck"], ["npm", "test"]],
  check_env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  stop_checks: 3,
  stop_blocks_used: 0,
};

export function setup(role: RunKind = "implement", gates: GateHooks | null = GATES, stopCheckMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "sf-gates-"));
  const workdir = join(root, "work");
  mkdirSync(workdir);
  const configDir = join(root, "claude-config");
  const sandbox = new GateSandbox();
  // One commit since the start, a small diff: every stop check passes unless a test changes it.
  sandbox.revLists["rev-list --reverse start..HEAD"] = "c1\n";
  sandbox.numstat = "1\t0\tsrc/a.ts\0";
  const runner = new ClaudeCodeRunner({
    sandbox,
    secrets,
    claudeConfigDir: configDir,
    homesDir: join(root, "homes"),
    models: { cheap: "c", standard: "s", strong: "x" },
    claudeBin: BIN,
    tools: { broker: { listTools: () => [], call: async () => ({ ok: true, content: null }) } as never, scanner },
  });
  const spec: AgentRunSpec = {
    run_id: "run_1" as AgentRunSpec["run_id"],
    work_item_id: "wi_1" as AgentRunSpec["work_item_id"],
    role,
    sandbox: { id: "sbx", workdir },
    system_prompt: "s",
    prompt: "p",
    tools: [],
    tool_grants: [],
    lease_token: 1,
    env_allowlist: {},
    deny_paths: [],
    writable_paths: [],
    model_class: "standard",
    timeout_ms: 60_000,
    signal: new AbortController().signal,
    ...(gates ? { gate_hooks: gates } : {}),
    ...(stopCheckMs === undefined ? {} : { stop_check_ms: stopCheckMs }),
  };
  return { root, workdir, configDir, sandbox, runner, spec };
}

/** Runs the fake agent in `mode`: through the runner and its hooks, or straight against the answerer. */
export async function drive(f: ReturnType<typeof setup>, mode: Mode): Promise<Pick<AgentRunResult, "status" | "gate_blocks" | "stop_selections">> {
  if (mode === "hooks") return f.runner.run(f.spec);
  const dir = join(f.configDir, GATE_HOOKS_DIR, f.spec.run_id);
  mkdirSync(dir, { recursive: true });
  const answers = await gateAnswerer({ dir, spec: { ...f.spec, gate_hooks: f.spec.gate_hooks!, stop_check_ms: f.spec.stop_check_ms ?? agentStopCheck.default! }, sandbox: f.sandbox, scanner, after }, f.spec.signal);
  const ask = async (req: unknown) => {
    const a = await answers.answer(req);
    if (a) await answers.sent(a);
    return a?.output as Record<string, never> | undefined;
  };
  await f.sandbox.agent({
    args: [],
    hooks: undefined,
    workdir: f.workdir,
    write: async (tool, path) => {
      const out = (await ask({ event: "pre_tool_use", tool_name: tool, file_path: path })) as { hookSpecificOutput?: { permissionDecisionReason: string } } | undefined;
      if (out?.hookSpecificOutput) return out.hookSpecificOutput.permissionDecisionReason;
      mkdirSync(join(path, ".."), { recursive: true });
      await writeFile(path, "x");
      return null;
    },
    stop: async () => ((await ask({ event: "stop" })) as { reason?: string } | undefined)?.reason ?? null,
  });
  const blocks = await answers.blocks();
  const selections = answers.selections();
  rmSync(dir, { recursive: true, force: true });
  return { status: "completed", ...(blocks.length > 0 ? { gate_blocks: blocks } : {}), ...(selections.length > 0 ? { stop_selections: selections } : {}) };
}

/** An agent that stops until it is allowed to, at most `max` times, and keeps every block reason. */
export const stopper = (reasons: string[], max = 10) => async (a: Agent) => {
  for (let i = 0; i < max; i++) {
    const why = await a.stop();
    if (why === null) return;
    reasons.push(why);
  }
};

/** A real timer for the hooks, as the runner gives them. */
export function after(ms: number, fn: () => void): () => void {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}

/** The answerer the hook host uses, with the Stop check's limit, in a fresh hook folder. */
export async function answerer(f: ReturnType<typeof setup>, stopCheckMs: number) {
  const dir = join(f.configDir, GATE_HOOKS_DIR, f.spec.run_id);
  mkdirSync(dir, { recursive: true });
  return gateAnswerer({ dir, spec: { ...f.spec, stop_check_ms: stopCheckMs, gate_hooks: f.spec.gate_hooks! }, sandbox: f.sandbox, scanner, after }, f.spec.signal);
}

/** The hook settings the runner passes, read from the fake claude's --settings (no hook is run). */
export async function hookSettings(f: ReturnType<typeof setup>): Promise<Hooks> {
  let hooks: Hooks | undefined;
  f.sandbox.agent = async (a) => void (hooks = a.hooks);
  await f.runner.run(f.spec);
  if (!hooks) throw new Error("no hooks in --settings");
  return hooks;
}
