import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, vi } from "vitest";
import { type Loaded, loadConfig } from "../../src/load-config.js";
import { Plugins } from "../../src/plugin-set.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { GitHubCredentials } from "../../src/interfaces/github-credentials.js";
import { type Secret, secretName } from "../../src/interfaces/secret-store.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../../src/impl/store/sqlite/sqlite-driver.js";
import { REGISTRY, type Registry, withPlugin } from "../../src/plugins.js";
import { doctorChecks } from "../../src/setup.js";
import { HealthMonitor } from "../../src/ui/health.js";
import { type UiDeps, type UiResponse, respond } from "../../src/ui/server.js";
import { fakeGitHubAccess } from "./fakes/github.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { LEARNED_PACK_DIR, PROJECT_PACK_DIR } from "../../src/packs/packs.js";
import { WorkerPool } from "../../src/worker/index.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "./fakes/runner.js";
import { FakeBroker } from "./fakes/broker.js";
import { cleanScanner, config as fakeConfig, silent, triageSpec, waitFor } from "./fakes/config.js";
import { issue, newStore, system } from "./store.js";

// Shared git fixtures for the tests that run real git (issue #469): one git call with a fixed identity and no
// global config, and a template layout built once per file that each test copies.

// No auto maintenance: after a commit, git starts `git maintenance run --auto --detach`, which outlives the commit and
// holds `.git/objects/maintenance.lock` for a moment. A copy() right after a template's last commit then read that
// file in the listing and found it gone (ENOENT naming `<copy>/repo/.git/objects`, the sandbox contract on CI).
export const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0",
  GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@example.com",
  GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@example.com",
};

/** Runs git in `cwd` with a fixed identity, no global config and no background maintenance; returns its trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
}

const tempDir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Every git folder's `config` under `dir`: a `.git` folder's, and a bare repository's (it holds HEAD). */
function gitConfigs(dir: string): string[] {
  const found: string[] = [];
  if (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "config"))) found.push(join(dir, "config"));
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== "objects" && e.name !== "refs") found.push(...gitConfigs(join(dir, e.name)));
  }
  return found;
}

/**
 * Registers a template in the current suite (a describe, or the file): `build(root)` runs once in beforeAll to
 * create the layout, and afterAll removes the template and every copy. `copy()` gives a test its own folder with
 * the same layout, as a realpath (the macOS tmp folder is a symlink); the template's path is rewritten to the copy
 * in each git config, so remote URLs point at the copy and no test shares a repository.
 */
export function gitTemplate(build: (root: string) => void): { copy: () => string } {
  let template = "";
  const copies: string[] = [];
  beforeAll(() => {
    template = tempDir("sf-git-template-");
    build(template);
  });
  afterAll(() => {
    for (const dir of [template, ...copies]) if (dir) rmSync(dir, { recursive: true, force: true });
  });
  return {
    copy: () => {
      const root = tempDir("sf-git-");
      copies.push(root);
      cpSync(template, root, { recursive: true, verbatimSymlinks: true });
      for (const config of gitConfigs(root)) {
        const text = readFileSync(config, "utf8");
        if (text.includes(template)) writeFileSync(config, text.replaceAll(template, root));
      }
      return root;
    },
  };
}

// Shared setup for the health tests (tests/health*.test.ts).
export const REPO_ROOT = join(import.meta.dirname, "../..");
export const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
/** A secret the fake GitHub login declares, so the scanner knows its value. */
export const FAKE_GH_KEY = secretName("FAKE_GH_KEY");

/** The page's whole request handling without a socket (respond() is what startUi runs per request). */
export async function get(d: UiDeps, path: string): Promise<UiResponse> {
  return respond(d, { method: "GET", url: path, host: "127.0.0.1:4310" });
}

/** A store for the health path: every call is recorded and throws, so a test can show none is made. */
export function untouchedStore(calls: string[]): FactoryStore {
  return new Proxy({} as FactoryStore, {
    get(_t, prop) {
      if (prop === "then") return undefined; // not a thenable
      const name = String(prop);
      return async () => {
        calls.push(name);
        throw new Error(`store.${name} called on the health path`);
      };
    },
  });
}

export function secret(value: string): Secret {
  return { name: secretName("GITHUB_TOKEN"), reveal: () => value, toString: () => "[secret]", toJSON: () => "[secret]" };
}

/** GitHub over a stubbed fetch: the repo (push allowed, no expiry header) and which labels exist. */
export function stubGitHub(labels: Set<string>): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    const label = path.split("/labels/")[1];
    if (label === undefined) return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
    return labels.has(decodeURIComponent(label)) ? new Response("{}", { status: 200 }) : new Response("Not Found", { status: 404 });
  });
}

export interface Setup {
  loaded: Loaded;
  storeCalls: string[];
  ghKey: string;
}

/**
 * A throwaway repo root with the SQLite store plugin replaced by `untouchedStore`, a fake GitHub login over a
 * stubbed fetch (its credentials fail with `tokenError` when given), and a real env-file secret file holding `fileExtra`.
 */
export async function setupDoctor(opts: { tokenError?: Error; fileExtra?: string; ghKey?: string; labels?: string[] } = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "sf-health-"));
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  const plugins = { ...(REAL.plugins as Record<string, unknown>), github_auth: "fake-gh", updater: "none" };
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, plugins, state_dir: "state", worktrees_dir: "wt" }));

  const ghKey = opts.ghKey ?? `key-${randomBytes(8).toString("hex")}`;
  const secretsDir = mkdtempSync(join(tmpdir(), "sf-health-secrets-"));
  const file = join(secretsDir, ".env");
  writeFileSync(file, `CLAUDE_CODE_OAUTH_TOKEN=oauth-${randomBytes(8).toString("hex")}\n${FAKE_GH_KEY}=${ghKey}\n${opts.fileExtra ?? ""}`, { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", file);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  // `claude --version` finds nothing: a deterministic FAIL, and no process is started.
  vi.stubEnv("PATH", mkdtempSync(join(tmpdir(), "sf-empty-path-")));

  const storeCalls: string[] = [];
  let registry: Registry = withPlugin(REGISTRY, "store", "sqlite", () => untouchedStore(storeCalls));
  const tokenError = opts.tokenError;
  const creds: GitHubCredentials = {
    token: async () => {
      if (tokenError) throw tokenError;
      return secret("tok");
    },
    grant: () => null,
  };
  registry = withPlugin(registry, "github_auth", "fake-gh", () => fakeGitHubAccess(creds), [{ name: FAKE_GH_KEY, purpose: "test" }]);
  stubGitHub(new Set(opts.labels ?? ["factory", "sf: triaging"]));
  return { loaded: await loadConfig(dir, { registry }), storeCalls, ghKey };
}

export async function uiFor(loaded: Loaded, clock = new FakeClock()) {
  const p = new Plugins(loaded);
  const scanner = await p.scanner(await p.secrets());
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  const d: UiDeps = { store, scanner, clock, lease_ms: 60_000, health: new HealthMonitor(() => doctorChecks(loaded), clock) };
  return { port: d, clock };
}

// Shared setup for the pack tests (tests/packs-*.test.ts).
export const SQLITE = { ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" } };

export const BASE_TRIAGE = [
  "You are the triage agent.",
  "",
  "## Scope",
  "",
  "Base scope rules.",
  "",
  "## Output",
  "",
  "Base output rules.",
  "",
].join("\n");


export const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * A code root (the base pack: prompts/, a factory.config.json) and a separate repo folder the config's repo.path
 * names. `config` is merged into the checked-in config on SQLite.
 */
export function fixture(config: Record<string, unknown> = {}, repo = temp("sf-packs-repo-")) {
  const codeRoot = temp("sf-packs-code-");
  write(join(codeRoot, "prompts", "triage.md"), BASE_TRIAGE);
  for (const p of ["implement", "review"]) write(join(codeRoot, "prompts", `${p}.md`), `${p} base\n`);
  const file = { ...SQLITE, repo: { ...(REAL.repo as object), path: repo }, state_dir: "state", worktrees_dir: "wt", ...config };
  write(join(codeRoot, "factory.config.json"), JSON.stringify(file));
  write(join(codeRoot, "secrets", ".env"), "GITHUB_TOKEN=gh\n");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(codeRoot, "secrets", ".env"));
  return { codeRoot, repo, project: join(repo, PROJECT_PACK_DIR), learned: join(codeRoot, "state", LEARNED_PACK_DIR) };
}

/** A non-guard plugin descriptor as plain JS: a KeepAwake that does nothing, tagged so the test can find it. */
export function awakePlugin(name: string): string {
  return `export default { kind: "awake", name: ${JSON.stringify(name)}, create: () => ({ pack: ${JSON.stringify(name)}, async hold() {}, async release() {} }) };\n`;
}

export const load = (codeRoot: string) => loadConfig(codeRoot);

export async function loadError(codeRoot: string): Promise<Error> {
  const err = await load(codeRoot).then(() => null, (e: Error) => e);
  if (!err) throw new Error("loadConfig succeeded");
  return err;
}

/** One triage run through a worker pool with the fake runner; returns the system prompt it received. */
export async function triagePrompt(loaded: Loaded): Promise<string> {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
  const runner = new FakeRunner({ triage: () => ({ output: triageSpec }) });
  const pool = new WorkerPool({
    id_prefix: "host:1", store, sandbox: new FakeSandbox(), runner, broker: new FakeBroker(), storage: new MemoryStorage(),
    clock, config: fakeConfig, prompts: loaded.prompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
  });
  const stop = new AbortController();
  const loops = pool.run(stop.signal);
  await waitFor(() => runner.specs.length > 0, "a triage run");
  stop.abort();
  await loops;
  return runner.specs[0]!.system_prompt;
}
