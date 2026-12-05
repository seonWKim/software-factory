import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { Bash, Edit, Glob, Grep, Read, Write } from "../../src/core/tools/index.js";
import type { RunId, WorkItemId } from "../../src/shared/types.js";
import type { OpenAICompatibleConfig } from "../../src/impl/openai/config.js";
import { OpenAICompatibleRunner } from "../../src/impl/runner/openai-compatible-runner.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import type { AgentRunSpec } from "../../src/interfaces/agent-runner.js";
import type { ExecOptions, ExecResult, Sandbox, SandboxHandle } from "../../src/interfaces/sandbox.js";
import type { Secret, SecretName, SecretStore } from "../../src/interfaces/secret-store.js";
import { type FakeOpenAIServer, type ScriptedResponse, completion, startFakeOpenAIServer } from "./fake-openai-server.js";

// Shared setup of the openai-compatible runner tests (issue #194, phase 4 of #163), used by
// tests/openai-compatible-runner*.test.ts. The runner's tool loop runs against the fake OpenAI server; its tools
// are the shared ones in src/core/tools, run in a real NoOpSandbox folder.

export const KEY = "sk-runner-test-key-5f2a9c0b7d1e";
export const ENV_SECRET = "ENV-FILE-CONTENT-71b3";
export const OUTSIDE_SECRET = "OUTSIDE-CONTENT-a90e";
export const DENIED_SECRET = "DENIED-CONTENT-3c55";
export const MODELS = { cheap: "m-cheap", standard: "m-standard", strong: "m-strong" };
const REPO_ROOT = join(import.meta.dirname, "..", "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
export const ANSWER_SCHEMA = { type: "object", required: ["answer"], additionalProperties: false, properties: { answer: { type: "string" } } };

let servers: FakeOpenAIServer[] = [];

/** Registers the afterEach that closes every server `serve` started and restores stubs and mocks. */
export function useFakeServers(): void {
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
}

export async function serve(...script: ScriptedResponse[]): Promise<FakeOpenAIServer> {
  const s = await startFakeOpenAIServer(script);
  servers.push(s);
  return s;
}

export class MapSecrets implements SecretStore {
  constructor(private readonly values: Record<string, string>) {}
  async get(name: SecretName): Promise<Secret | null> {
    const v = this.values[name];
    if (v === undefined) return null;
    return { name, reveal: () => v, toString: () => "[secret]", toJSON: () => "[secret]" };
  }
  async valuesForScan(): Promise<readonly string[]> {
    return Object.values(this.values);
  }
}

/** A NoOpSandbox that records every command and environment the tools ran with. */
export class RecordingSandbox implements Sandbox {
  readonly calls: { cmd: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
  private readonly inner = new NoOpSandbox(join(tmpdir(), "sf-oc-runner-unused"));
  create = this.inner.create.bind(this.inner);
  updateBase = this.inner.updateBase.bind(this.inner);
  copyIn = this.inner.copyIn.bind(this.inner);
  copyOut = this.inner.copyOut.bind(this.inner);
  destroy = this.inner.destroy.bind(this.inner);
  exec(h: SandboxHandle, cmd: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    this.calls.push({ cmd, env: opts.env });
    return this.inner.exec(h, cmd, opts);
  }
}

// Live bindings: set by the hooks `useWorkdir` registers, read by the tests.
export let root: string;
export let workdir: string;
export let outside: string;
export let handle: SandboxHandle;

/** Registers the hooks that build the run folder (`workdir`), a folder beside it (`outside`) and the sandbox `handle`, and remove them. */
export function useWorkdir(): void {
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sf-oc-runner-")));
    workdir = join(root, "run");
    mkdirSync(join(workdir, "docs"), { recursive: true });
    writeFileSync(join(workdir, "docs", "notes.txt"), "the answer is 42\n");
    writeFileSync(join(workdir, "docs", "keyed.txt"), `the key is ${KEY}\n`);
    writeFileSync(join(workdir, ".env"), `X=${ENV_SECRET}\n`);
    mkdirSync(join(workdir, "vault"));
    writeFileSync(join(workdir, "vault", "key.txt"), `${DENIED_SECRET}\n`);
    outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), `${OUTSIDE_SECRET}\n`);
    handle = { id: "sbx_oc", workdir };
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

export function spec(over: Partial<AgentRunSpec> = {}): AgentRunSpec {
  return {
    run_id: "run_oc" as RunId,
    work_item_id: "wi_oc" as WorkItemId,
    role: "implement",
    sandbox: handle,
    system_prompt: "You are a test agent.",
    prompt: "Do the task.",
    tools: [Read, Glob, Grep, Write, Edit, Bash],
    tool_grants: [],
    lease_token: 1,
    env_allowlist: {},
    deny_paths: [join(workdir, "vault")],
    writable_paths: [],
    model_class: "standard",
    timeout_ms: 30_000,
    output_schema: ANSWER_SCHEMA,
    signal: new AbortController().signal,
    ...over,
  };
}

export function runner(server: FakeOpenAIServer, opts: { sandbox?: Sandbox; now?: () => number; config?: OpenAICompatibleConfig | null } = {}) {
  const config = opts.config === null ? undefined : (opts.config ?? { base_url: server.baseUrl, models: MODELS });
  return new OpenAICompatibleRunner({
    sandbox: opts.sandbox ?? new RecordingSandbox(),
    secrets: new MapSecrets({ OPENAI_COMPATIBLE_API_KEY: KEY }),
    config,
    ...(opts.now && { now: opts.now }),
  });
}

let callN = 0;
/** A 200 completion asking for one tool call. */
export function toolCall(name: string, args: unknown, extra: { model?: string; prompt_tokens?: number; completion_tokens?: number } = {}): ScriptedResponse {
  callN++;
  return {
    status: 200,
    body: completion({ text: null, tool_calls: [{ id: `call_${callN}`, type: "function", function: { name, arguments: JSON.stringify(args) } }], ...extra }),
  };
}
/** A 200 completion with a final text answer. */
export function final(answer: unknown, extra: { model?: string; prompt_tokens?: number; completion_tokens?: number } = {}): ScriptedResponse {
  return { status: 200, body: completion({ text: typeof answer === "string" ? answer : JSON.stringify(answer), ...extra }) };
}

type Body = { model: string; messages: { role: string; content: string | null; tool_call_id?: string }[]; tools?: { function: { name: string } }[] };
export const body = (s: FakeOpenAIServer, i: number) => JSON.parse(s.requests[i]!.body) as Body;
/** The tool messages the model got back in request `i`. */
export const toolMessages = (s: FakeOpenAIServer, i: number) => body(s, i).messages.filter((m) => m.role === "tool").map((m) => m.content ?? "");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
}

/** A throwaway repo root with its own config, prompts, a git repo with an origin, and a secret file. */
export function configRoot(opts: { plugins?: Record<string, unknown>; baseUrl?: string }): { dir: string; secretsFile: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-oc-root-")));
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  git(dir, "clone", "--quiet", origin, repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "init");
  git(repo, "push", "--quiet", "origin", "main");
  const plugins = { ...(REAL.plugins as Record<string, unknown>), updater: "none", sandbox: "noop", ...opts.plugins };
  const config: Record<string, unknown> = {
    ...REAL, store: { type: "sqlite" }, plugins, state_dir: "state", worktrees_dir: "wt",
    repo: { ...(REAL.repo as Record<string, unknown>), path: repo },
  };
  if (opts.baseUrl) config.openai_compatible = { base_url: opts.baseUrl, models: MODELS };
  else delete config.openai_compatible;
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify(config));
  const secrets = realpathSync(mkdtempSync(join(tmpdir(), "sf-oc-secrets-")));
  const secretsFile = join(secrets, ".env");
  writeFileSync(secretsFile, `CLAUDE_CODE_OAUTH_TOKEN=\nOPENAI_COMPATIBLE_API_KEY=${KEY}\n`, { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", secretsFile);
  return { dir, secretsFile };
}
