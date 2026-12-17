// Shared setup for the plugin registry tests: fixtures, the descriptor list, the expected-implementation map and helpers.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, vi } from "vitest";
import { type Loaded } from "../../src/load-config.js";
import { Plugins } from "../../src/plugin-set.js";
import { CaffeinateKeepAwake } from "../../src/impl/awake/caffeinate-keep-awake.js";
import { DarwinHostMetrics } from "../../src/impl/host-metrics/darwin-host-metrics.js";
import { GitHubToolBroker } from "../../src/impl/github/github-tool-broker.js";
import { ListAllCapabilitySearch } from "../../src/impl/capability/list-all-capability-search.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { SystemClock } from "../../src/impl/clock/system-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import { GitHubClient } from "../../src/impl/github/github-client.js";
import { ClaudeCliLLMProvider } from "../../src/impl/llm/claude-cli-llm-provider.js";
import { ClaudeCodeRunner } from "../../src/impl/runner/claude-code-runner.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import { PoolSandbox } from "../../src/impl/sandbox/pool-sandbox.js";
import { EnvFileSecretStore } from "../../src/impl/secrets/env-file-secret-store.js";
import { GitHubIssueSource } from "../../src/impl/github/github-issue-source.js";
import { GitHubForge } from "../../src/impl/github/github-forge.js";
import { FsSharedStorage } from "../../src/impl/storage/fs-shared-storage.js";
import { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import { GitWorktreeUpdater } from "../../src/impl/updater/git-worktree.js";
import { HttpNetworkProbe } from "../../src/impl/network-probe/http-network-probe.js";
import { SqlBus } from "../../src/bus/index.js";
import { TimeBasedTicks } from "../../src/shared/ticks/plugins/time-based/time-based-tick-generator.js";
import { JournalEngines } from "../../src/worker/engine/plugins/journal/journal-engine.js";
import { NoTacitLedger } from "../../src/impl/tacit/no-tacit-ledger.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { Secret, SecretName, SecretStore } from "../../src/shared/secret-store.js";
import { type Contexts, PLUGIN_ROOT, type PluginDescriptor, findPluginFiles, type PluginKind, createPlugin } from "../../src/plugins.js";
import { TokenCredentials } from "../../src/impl/github/token-credentials.js";
import { tempDir } from "../helpers/temp-dir.js";

export const REPO_ROOT = join(import.meta.dirname, "..", "..");
export const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
export type Ctor = abstract new (...args: never[]) => unknown;

/**
 * The implementation class behind the default selection (darwin), for the defaults test only. Other plugins
 * are covered by the property tests over every discovered descriptor, so a new plugin edits no test here.
 */
export const EXPECTED: { [K in PluginKind]: Record<string, Ctor> } = {
  store: { sqlite: SqlFactoryStore },
  sandbox: { noop: NoOpSandbox, pool: PoolSandbox },
  runner: { "claude-code": ClaudeCodeRunner },
  llm: { "claude-cli": ClaudeCliLLMProvider },
  secrets: { "env-file": EnvFileSecretStore },
  egress: { pattern: PatternEgressScanner },
  broker: { github: GitHubToolBroker },
  storage: { fs: FsSharedStorage },
  source: { "github-issues": GitHubIssueSource },
  capability: { "list-all": ListAllCapabilitySearch },
  clock: { system: SystemClock },
  updater: { "git-worktree": GitWorktreeUpdater },
  awake: { caffeinate: CaffeinateKeepAwake },
  host_metrics: { darwin: DarwinHostMetrics },
  github_auth: { token: TokenCredentials },
  // Optional with no default plugin (issue #172); github-issues among the sources implies github (issue #273).
  forge: { github: GitHubForge },
  network_probe: { http: HttpNetworkProbe },
  bus: { sql: SqlBus },
  ticks: { "time-based": TimeBasedTicks },
  engine: { journal: JournalEngines },
  tacit: { none: NoTacitLedger },
  // Optional, selected as a list by the top-level `calendar` key, default []: no provider (google-calendar) is a default.
  calendar: {},
  // Optional with no default (design 08-schedules): leaving plugins.schedule_action out selects no action.
  schedule_action: {},
  // Optional (design 06-measurement): leaving plugins.eval_source out selects no source, as `none` does.
  eval_source: {},
  // Optional with no default (design 08-activity): leaving plugins.activity_source out selects no source; chrome is not a default.
  activity_source: {},
  // Optional with no default (design 05-computer-use): leaving plugins.computer out selects no plugin.
  computer: {},
  // Optional with no default (design 08-schedules-actions): leaving plugins.step_browser out selects none; no plugin is registered yet.
  step_browser: {},
  // Optional with no default (design 05-browser): browser.backend left out or none selects no backend; headless is a plain object.
  browser: {},
  // Optional with no default (docs/plugins/path-chooser.md): leaving plugins.path_chooser out selects none.
  path_chooser: {},
};

/** Every descriptor file under src/impl with what it exports, loaded the way the registry loads them. */
export const DESCRIPTORS = await Promise.all(
  findPluginFiles([PLUGIN_ROOT]).map(async (file) => ({
    file,
    descriptor: ((await import(pathToFileURL(file).href)) as { default: PluginDescriptor }).default,
  })),
);

export const GUARDS = ["secrets", "egress", "broker"] as const;

/** Today's config shape: no `plugins` object. */
export function withoutPlugins(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { plugins: _, ...rest } = REAL;
  return { ...rest, ...over };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A PATH whose first entry holds a fake `caffeinate`, so the caffeinate plugin builds on any OS. */
export function pathWithFakeCaffeinate(): string {
  const dir = tempDir("sf-bin-");
  writeFileSync(join(dir, "caffeinate"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "caffeinate"), 0o755);
  return [dir, process.env.PATH ?? ""].join(delimiter);
}

/** A throwaway repo root with its own config, prompts, state dir and secret file. */
export function root(config: Record<string, unknown>, secrets = "GITHUB_TOKEN=gh\n"): string {
  const dir = tempDir("sf-plugins-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...config, state_dir: "state", worktrees_dir: "wt" }));
  mkdirSync(join(dir, "secrets"));
  writeFileSync(join(dir, "secrets", ".env"), secrets);
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets", ".env"));
  return dir;
}

export class MapSecrets implements SecretStore {
  async get(name: SecretName): Promise<Secret | null> {
    return { name, reveal: () => "pw", toJSON: () => `[secret ${name}]` };
  }
  async valuesForScan(): Promise<readonly string[]> {
    return [];
  }
}

/** A full context, so any plugin of any interface can be built. */
export async function context(loaded: Loaded): Promise<Contexts[PluginKind] & Record<string, unknown>> {
  const base = new Plugins(loaded).base;
  const secrets = new MapSecrets();
  const clock = new FakeClock();
  const github = new GitHubClient(new TokenCredentials(secrets));
  mkdirSync(join(loaded.stateDir, "db"), { recursive: true });
  const store = (await createPlugin(loaded.registry, "store", "sqlite", { ...base, secrets, clock })) as FactoryStore;
  const scanner = new PatternEgressScanner(async () => []);
  const sandbox = new NoOpSandbox(join(loaded.root, "wt"));
  // Updater: a runner and launcher that fail if used; constructing a plugin must not run anything.
  const run = async () => {
    throw new Error("the updater ran a command at construction");
  };
  const launcher = {
    launch() {
      throw new Error("the updater launched a child at construction");
    },
  };
  const log = { info() {}, warn() {}, error() {} };
  return { ...base, secrets, clock, github, store, scanner, sandbox, capabilities: [], run, launcher, log } as never;
}
