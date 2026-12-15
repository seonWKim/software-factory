// What a plugin descriptor file (`*.plugin.ts` beside its implementation under src/impl/) builds with
// definePlugin, and the registry types the loader in src/plugins.ts fills from those files (design D6).
//
// Kept apart from src/plugins.ts on purpose: src/plugins.ts imports every descriptor at startup (top-level
// await), so a descriptor that imported src/plugins.ts back would wait on itself. Descriptors import this
// module only.

import { join } from "node:path";
import type { Loaded } from "./load-config.js";
import type { Logger } from "./shared/log.js";
import type { ActivitySource } from "./activity/activity-source.js";
import type { AgentRunner } from "./shared/agent-runner.js";
import type { AutomationChat, StepBrowser } from "./shared/step-browser.js";
import type { CalendarSource } from "./interfaces/calendar-source.js";
import type { Computer } from "./interfaces/computer.js";
import type { BrowserBackend } from "./interfaces/browser.js";
import type { PathChooser } from "./path-chooser/path-chooser.js";
import type { Capability, CapabilitySearch } from "./interfaces/capability-search.js";
import type { Clock } from "./interfaces/clock.js";
import type { EgressScanner } from "./shared/egress-scanner.js";
import type { FactoryStore } from "./interfaces/factory-store.js";
import type { Forge } from "./shared/forge.js";
import type { KeepAwake } from "./shared/keep-awake.js";
import type { HostMetrics } from "./interfaces/host-metrics.js";
import type { LLMProvider } from "./shared/llm-provider.js";
import type { NetworkProbe } from "./interfaces/network-probe.js";
import type { ExecutionEngines } from "./worker/engine/index.js";
import type { Sandbox } from "./shared/sandbox.js";
import type { SecretName, SecretStore } from "./shared/secret-store.js";
// Re-exported so a component's plugin declares its secret names without importing a legacy folder (RFC 0015 §9).
export { secretName } from "./shared/secret-store.js";
import type { ScheduleAction } from "./interfaces/schedule-action.js";
import type { ScheduleActionRoutes } from "./controller/units/schedule/plugins/ports.js";
import type { ToolSpec } from "./shared/tools/types.js";
import type { SharedStorage } from "./interfaces/shared-storage.js";
import type { SkillEvalSource } from "./interfaces/skill-eval-source.js";
import type { SourceAdapter } from "./shared/source-adapter.js";
import type { TacitLedger } from "./interfaces/tacit-ledger.js";
import type { ToolBroker } from "./shared/tool-broker.js";
import type { ChildLauncher, CommandRunner, Updater } from "./shared/updater.js";
import type { GitHubAccess, GitHubApi, GitHubCredentials } from "./interfaces/github-credentials.js";
import type { BusPlugin } from "./bus/index.js";
import type { TickSource } from "./shared/ticks/tick-generator.js";

/** What each interface's plugins produce. The key is the interface's short name, used in config and errors. */
export interface Instances {
  store: FactoryStore;
  sandbox: Sandbox;
  runner: AgentRunner;
  llm: LLMProvider;
  secrets: SecretStore;
  egress: EgressScanner;
  broker: ToolBroker;
  storage: SharedStorage;
  source: SourceAdapter;
  capability: CapabilitySearch;
  clock: Clock;
  updater: Updater;
  awake: KeepAwake;
  /** Reads the host's memory and swap (docs/plugins/host-metrics.md) for the host memory alarms (design 05-alarms). */
  host_metrics: HostMetrics;
  /** The credentials and the one forge client over them (docs/plugins/github-credentials.md). */
  github_auth: GitHubAccess;
  forge: Forge;
  network_probe: NetworkProbe;
  /** Builds each component's EventBus and the retry scheduler (docs/plugins/event-bus.md). */
  bus: BusPlugin;
  /** Makes each component's TickGenerator (docs/plugins/tick-generator.md). */
  ticks: TickSource;
  /** One ExecutionEngine per worker loop (docs/plugins/execution-engine.md). */
  engine: ExecutionEngines;
  /** The owner's tacit-knowledge ledger, where pushbacks are captured (docs/plugins/tacit-ledger.md). */
  tacit: TacitLedger;
  /** A calendar the factory reads (docs/plugins/calendar-source.md); selected as a list by the top-level `calendar` key. */
  calendar: CalendarSource;
  /** What a fired schedule occurrence runs (docs/plugins/schedule-action.md); optional, no default. */
  schedule_action: ScheduleAction;
  /** Where `factory eval import` reads a skill's cases (docs/plugins/skill-eval-source.md); optional, read only. */
  eval_source: SkillEvalSource;
  /** Where the owner's activity events come from (docs/plugins/activity-source.md, design 08-activity); optional, no default. */
  activity_source: ActivitySource;
  /** The owner's desktop the computer.run loop acts on (docs/plugins/computer.md, design 05-computer-use); optional, no default. */
  computer: Computer;
  /** Plays back an accepted suggestion's checked steps in the owner's own Chrome (docs/plugins/step-browser.md, design 08-schedules-actions); optional, no default. */
  step_browser: StepBrowser;
  /** The browser a build agent's Browser tool and browser.read open pages in (docs/plugins/browser.md, design 05-browser); optional, no default. */
  browser: BrowserBackend;
  /** Opens the owner's OS folder or file chooser for system.choose_path (docs/plugins/path-chooser.md); optional, no default. */
  path_chooser: PathChooser;
}

// @companion-of plugin-kind: add the new interface to Instances (and Contexts when its plugins need one).
export type PluginKind = keyof Instances;

/**
 * Kinds config may leave unselected (issue #172): no plugin is their default, and an absent value or "none"
 * selects nothing. Never a guard. `calendar` is selected as a list (`calendars` in the Selection), never one name.
 */
type OptionalKind = "forge" | "calendar" | "schedule_action" | "eval_source" | "activity_source" | "computer" | "step_browser" | "browser" | "path_chooser";

/** Everything a plugin may read: the loaded config, plus the extra values a canary run adds to the scan. */
export interface BaseContext {
  loaded: Loaded;
  repo: { owner: string; name: string };
  /** Values that are not secrets of ours but must never leave (the G6 canary). */
  extraScanValues: readonly string[];
}

/**
 * The claude CLI's config dir and the per-run home dirs, under the state dir. Here, in the kernel, so the runner,
 * the claude-cli provider and the container sandbox share one definition (re-exported by src/impl/claude/claude-shared.ts).
 */
export const claudeDirs = (c: BaseContext) => ({
  claudeConfigDir: join(c.loaded.stateDir, "agents", "claude-config"),
  homesDir: join(c.loaded.stateDir, "agents", "homes"),
});

/** The folder under the harness config dir that holds one sub-folder per run with gate hooks (re-exported by src/impl/runner/gate-hooks.ts). */
export const GATE_HOOKS_DIR = "gate-hooks";
/** The spec file in a run's gate hook folder, naming the hook host's socket (re-exported by src/impl/runner/gate-hooks.ts). */
export const HOOK_SPEC = "spec.json";

/** The typed context each interface's factories get: only the dependencies that interface needs. */
export interface Contexts {
  store: BaseContext & { secrets: SecretStore; clock: Clock };
  sandbox: BaseContext;
  /**
   * `broker` and `scanner`: what a runner needs to expose granted broker tools to its agent (`tool_grants`). build()
   * passes both (the broker is built first); callers that grant nothing (canary, golden) may leave them out.
   */
  runner: BaseContext & { sandbox: Sandbox; secrets: SecretStore; broker?: ToolBroker; scanner?: EgressScanner };
  llm: BaseContext & { secrets: SecretStore };
  secrets: BaseContext;
  egress: BaseContext & { secrets: SecretStore };
  broker: BaseContext & { github: GitHubApi; credentials: GitHubCredentials; secrets: SecretStore; store: FactoryStore; scanner: EgressScanner; clock: Clock };
  storage: BaseContext;
  /**
   * `store`: what a source that keeps its intake in the store reads (the `local` source, issue #199). `secrets`,
   * `scanner` and `log`: what a source with its own credentials and its own posts needs (the `slack` source,
   * issue #109: its tokens from the SecretStore, G5 on every message before it is posted).
   */
  /** `clock`: build() always passes it; a polled source needs it (the GitHub source's starting point). */
  source: BaseContext & { github: GitHubApi; store: FactoryStore; secrets: SecretStore; scanner: EgressScanner; log: Logger; clock?: Clock };
  capability: BaseContext & { capabilities: readonly Capability[] };
  clock: BaseContext;
  /** The `dev` supervisor's: a command runner (runProcess) and a child launcher, both fakeable. */
  updater: BaseContext & { run: CommandRunner; launcher: ChildLauncher; clock: Clock; log: Logger };
  awake: BaseContext & { clock: Clock };
  /** `run`: the command runner its plugins read the host with (runProcess), fakeable; building runs nothing. */
  host_metrics: BaseContext & { run: CommandRunner };
  github_auth: BaseContext & { secrets: SecretStore; clock: Clock };
  /** `credentials`: what a run's push needs; only outbound's targets call the forge's writes (RFC 0015 M7, G2). */
  forge: BaseContext & { github: GitHubApi; credentials?: GitHubCredentials };
  /** The network pause's probe (design §5 Restarts): the selection and the config name its endpoints. */
  network_probe: BaseContext;
  /** The database comes later, per component, from the role that runs it. */
  bus: BaseContext;
  ticks: BaseContext;
  /** The journal keeps its steps in the store's database. */
  engine: BaseContext & { store: FactoryStore };
  /** Built for the controller only; the plugin finds its own home. */
  tacit: BaseContext;
  /** `secrets`: what a provider reads its credentials from. `clock`: "now", for the provider's own window. */
  calendar: BaseContext & { secrets: SecretStore; clock: Clock };
  /**
   * Built for the controller only, when `plugins.schedule_action` names it: the store, the runner and sandbox an
   * agent action runs in, the scanner (G5 on all it stores or files), the read-only tools an agent gets, the project
   * key its items go into, and one route per action kind (src/controller/units/schedule/plugins/).
   */
  schedule_action: BaseContext & { store: FactoryStore; runner: AgentRunner; sandbox: Sandbox; scanner: EgressScanner; tools: readonly ToolSpec[]; project: string; routes: ScheduleActionRoutes };
  /** Built by `factory eval import` only; the plugin finds its own home. */
  eval_source: BaseContext;
  /** `clock`: when the source saw an event, if it does not say. The source posts through the function it is started with. */
  activity_source: BaseContext & { clock: Clock };
  /** Only the config: the run loop holds the clock, the scanner and the store. */
  computer: BaseContext;
  /**
   * Built on Confirm only, by automation.run (src/api/capabilities/automation.ts), which hands it each checked run:
   * `store` holds the pending run a paired source claims, `clock` times the wait for that claim, `chat` takes the
   * result of a run nothing claimed (compose passes NO_AUTOMATION_CHAT until the owner's chat exists).
   */
  step_browser: BaseContext & { store: FactoryStore; clock: Clock; chat: AutomationChat };
  /** `clock`: what cuts off each wait of the browser (launch, load, read, screenshot). */
  browser: BaseContext & { clock: Clock };
  /** Only the config: the chooser opens a dialog on this host and holds nothing. */
  path_chooser: BaseContext;
}

/** What a plugin's setup hook gets: the forge client (no credentials), and where to print its progress lines. */
export interface SetupContext extends BaseContext {
  github: GitHubApi;
  print: (line: string) => void;
}

export type SetupHook = (ctx: SetupContext) => Promise<void>;

/**
 * What a plugin's connect hook gets (`factory setup <kind> <command>`): plain values and functions only. `secrets`
 * reads the secret file as if the plugin were selected; it stays read-only, so the hook writes through
 * `storeSecrets` (every value at once, after all its checks) and `removeSecrets`. `ask.hidden` reads a value
 * without echoing it. Nothing a hook prints may carry a secret value.
 */
export interface ConnectContext {
  secretsFile: string;
  secrets: SecretStore;
  ask: { yesNo(question: string, dflt: boolean): Promise<boolean>; hidden(prompt: string): Promise<string> };
  print: (line: string) => void;
  openBrowser: (url: string) => Promise<void>;
  storeSecrets: (values: ReadonlyMap<SecretName, string>) => Promise<void>;
  removeSecrets: (names: readonly SecretName[]) => Promise<void>;
  clock: Clock;
}

/**
 * A plugin's account connection: `factory setup <kind> <command>` runs `connect`, and `--disconnect` runs
 * `disconnect`; the CLI then lists or unlists the plugin in its kind's config key. A failure throws; its message is
 * printed, so it never holds a secret value. Only the calendar kind, selected by a top-level list, takes one.
 */
export interface ConnectHook {
  /** The word after `factory setup <kind>`; unique within the kind. */
  command: string;
  /** The name the dashboard shows the owner for this plugin, in plain words. Absent: the plugin's own name. */
  label?: string;
  connect(ctx: ConnectContext): Promise<void>;
  disconnect(ctx: ConnectContext): Promise<void>;
  /**
   * Whether this build carries the default sign-in a plain connect uses (a factory OAuth client). Absent: the hook
   * has no such option, and its plain connect is its only way in, so it counts as present.
   */
  hasDefault?(): Promise<boolean>;
}

export type PluginFactory<K extends PluginKind> = (ctx: Contexts[K]) => Instances[K] | Promise<Instances[K]>;

/** One secret a plugin reads from the SecretStore, with one line on what it is for. */
export interface SecretDeclaration {
  name: SecretName;
  purpose: string;
  /**
   * Declarations with the same `oneOf` label are alternatives: one present value is enough (for
   * example the model credential, an OAuth token or an API key). Absent: the secret is required.
   */
  oneOf?: string;
}

/**
 * When a plugin is its interface's default (used for a `plugins` key config leaves out).
 * `true`: on every platform no other plugin of the kind claims by name. `{ platforms }`: on those
 * `process.platform` values only (awake: `caffeinate` on `darwin`, `none` with `true` elsewhere; host_metrics likewise).
 */
export type PluginDefault = true | { readonly platforms: readonly string[] };

/** One plugin, described in its own `*.plugin.ts` file as `export default definePlugin({...})`. */
export interface PluginDescriptor<K extends PluginKind = PluginKind> {
  kind: K;
  /** The name config selects; unique within the kind. */
  name: string;
  create: PluginFactory<K>;
  /** The secret names this plugin reads (none if left out); see declaredSecrets. */
  secrets?: readonly SecretDeclaration[];
  /** One-time work `npm run setup` does for this plugin when it is selected (the github-issues labels); see selectedSetups. */
  setup?: SetupHook;
  /** How `factory setup <kind> <command>` connects this plugin's account; see connectHooks. */
  connect?: ConnectHook;
  /**
   * Absent: not a default. store takes none: its top-level config key always picks one. Optional
   * kinds (forge) take none either: leaving their key out selects nothing.
   */
  default?: PluginDefault;
}

/** Typed identity: checks the factory against its kind's context and instance types. */
export function definePlugin<K extends PluginKind>(descriptor: PluginDescriptor<K>): PluginDescriptor<K> {
  return descriptor;
}

/** The default plugin names of one kind: per platform, else the fallback. */
export interface KindDefaults {
  fallback?: string;
  platforms: Readonly<Record<string, string>>;
}

export interface InterfaceEntry<K extends PluginKind> {
  /** The interface's TypeScript name; also its heading in docs/plugins.md. */
  interface: string;
  /** Where config selects it, for error messages. */
  configKey: string;
  /** Guards can be switched but never disabled (architecture §5). */
  guard: boolean;
  /** Optional kinds (forge): no default, and an absent value or "none" selects nothing. Never a guard. */
  optional: boolean;
  plugins: Readonly<Record<string, PluginFactory<K>>>;
  /**
   * The secret names each plugin reads, one per plugin name (an empty list for none). The SecretStore
   * loads and scans exactly the union of the selected plugins' names (declaredSecretNames).
   */
  secrets: Readonly<Record<string, readonly SecretDeclaration[]>>;
  /** The setup hook of each plugin that has one. */
  setups: Readonly<Record<string, SetupHook>>;
  /** The connect hook of each plugin that has one. */
  connects: Readonly<Record<string, ConnectHook>>;
  /** From the descriptors' `default` fields. */
  defaults: KindDefaults;
}

export type Registry = { readonly [K in PluginKind]: InterfaceEntry<K> };

/**
 * One plugin name per interface, as selected by config. `plugins.source` may list several sources (design
 * 2026-11-01): then `sources` holds them all, in config order, and `source` is the first. `plugins.runner` and
 * `plugins.llm` may list a fallback chain (design 2026-11-07) the same way, in `runners` and `llms`. A single
 * name, or a list of one, leaves the list out, so the selection is exactly what one name always gave. An
 * optional kind (forge) is absent when config selects none.
 */
export type Selection = { [K in Exclude<PluginKind, OptionalKind>]: string } & { [K in OptionalKind]?: string } & {
  sources?: readonly string[];
  runners?: readonly string[];
  llms?: readonly string[];
  /** The CalendarSource plugins the top-level `calendar` key lists, in config order; absent when it lists none. */
  calendars?: readonly string[];
};

/** Every selected SourceAdapter plugin name, in config order: `sources`, or `[source]` when one is selected. */
export function selectedSources(selection: Selection): readonly string[] {
  return selection.sources ?? [selection.source];
}

/** Every selected CalendarSource plugin name, in config order: none unless the top-level `calendar` key lists some. */
export function selectedCalendars(selection: Selection): readonly string[] {
  return selection.calendars ?? [];
}

/** The AgentRunner fallback chain, in config order: `runners`, or `[runner]` when one is selected. */
export function selectedRunners(selection: Selection): readonly string[] {
  return selection.runners ?? [selection.runner];
}

/** The LLMProvider fallback chain, in config order: `llms`, or `[llm]` when one is selected. */
export function selectedLlms(selection: Selection): readonly string[] {
  return selection.llms ?? [selection.llm];
}

function selectedNames(selection: Selection, kind: PluginKind): readonly string[] {
  if (kind === "source") return selectedSources(selection);
  if (kind === "runner") return selectedRunners(selection);
  if (kind === "llm") return selectedLlms(selection);
  if (kind === "calendar") return selectedCalendars(selection);
  const name = selection[kind];
  return name === undefined ? [] : [name];
}

/**
 * Every secret the selected plugins declare, one entry per name (in interface order; purposes of a
 * name declared by several plugins are joined with "; "). What setup and doctor list.
 */
export function declaredSecrets(registry: Registry, selection: Selection): SecretDeclaration[] {
  const byName = new Map<SecretName, SecretDeclaration>();
  for (const kind of Object.keys(registry) as PluginKind[]) {
    const names = selectedNames(selection, kind);
    for (const d of names.flatMap((n) => registry[kind].secrets[n] ?? [])) {
      const seen = byName.get(d.name);
      if (!seen) byName.set(d.name, { ...d });
      else if (!seen.purpose.includes(d.purpose)) seen.purpose = `${seen.purpose}; ${d.purpose}`;
    }
  }
  return [...byName.values()];
}

/** The setup hooks of the selected plugins, in interface order, each with the plugin it belongs to. What `npm run setup` runs. */
export function selectedSetups(registry: Registry, selection: Selection): { kind: PluginKind; name: string; setup: SetupHook }[] {
  return (Object.keys(registry) as PluginKind[]).flatMap((kind) =>
    selectedNames(selection, kind).flatMap((name) => {
      const setup = registry[kind].setups[name];
      return setup ? [{ kind, name, setup }] : [];
    }),
  );
}

/** Every plugin's connect hook, selected or not, in interface order: what `factory setup <kind> <command>` runs. */
export function connectHooks(registry: Registry): { kind: PluginKind; name: string; hook: ConnectHook }[] {
  return (Object.keys(registry) as PluginKind[]).flatMap((kind) =>
    Object.entries(registry[kind].connects).map(([name, hook]) => ({ kind, name, hook })),
  );
}

/** The secret set: the union of the names the selected plugins declare. The SecretStore loads and scans these. */
export function declaredSecretNames(registry: Registry, selection: Selection): ReadonlySet<SecretName> {
  return new Set(declaredSecrets(registry, selection).map((d) => d.name));
}
