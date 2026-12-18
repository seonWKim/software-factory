// A CLI command (RFC 0015 §6.1): one folder under cli/handlers/<command>/ holding a `<command>.command.ts`
// whose default export is defineCommand(...). main.ts finds them by pattern; nothing lists them centrally.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CliEnvironment, CliIdentity } from "../shared/cli-identity.js";
import type { Plugins } from "../plugin-set.js";
import type { Routine, RoutineFields } from "../shared/stores/routines.js";
import type { AuthAction, AuthProvider } from "../shared/auth-provider.js";
import type { UserId, WorkItem } from "../shared/types.js";
import type { Authored, SkillEvalAuthoring, TriedCase } from "../runtime/index.js";
import type { LoadedConfig } from "../shared/config-types.js";
import type { ModelTable } from "../shared/model-choice.js";
import type { ProjectRef } from "../shared/project.js";
import type { RoleDescriptor } from "../shared/role.js";
import type { Sandbox } from "../shared/sandbox.js";
import type { AgentRunner } from "../shared/agent-runner.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { Logger } from "../shared/log.js";
import type { SettingsLayers } from "../shared/settings-values.js";
import type { PROJECT_SETTABLE_KEYS, SettableKey } from "../shared/settings-keys.js";
import type { AddScheduleInput, ScheduleResult } from "../core/schedule.js";
import type { ScheduleStore } from "../shared/stores/schedule.js";
import type { KeepAwake } from "../shared/keep-awake.js";
import type { RoleStates } from "../shared/updater.js";
export type { CleanupStore } from "../cleanup/index.js";
import type { CleanupStore, PassResult } from "../cleanup/index.js";
import type { Check } from "../core/health-check.js";
import type { SkillStarter } from "../core/skill-eval-starter.js";
import type { SqlDriver } from "../state/index.js";
import type { UiDeps } from "../ui/deps.js";
import type { UiPauses } from "../ui/pause-api.js";
import type { MigrateDeps, UiMigrate } from "../ui/migrate-api.js";
import type { ApiDeps } from "../ui/api.js";
import type { EvalsWriteDeps } from "../ui/evals-api.js";
import { loadedIdentity } from "./support.js";

export type { CliIdentity } from "../shared/cli-identity.js";
export type { Routine, RoutineFields };

/** The store, as the registry builds it (src/interfaces/factory-store.ts), derived so this file imports no interface module. */
export type FactoryStore = Awaited<ReturnType<InstanceType<typeof Plugins>["store"]>>;
/** The routine writes (src/core/check-page.ts RoutineWrite). */
export type RoutineWrite = "add" | "edit" | "pause" | "resume" | "delete" | "run";

/** The loaded config, as the plugin registry takes it. */
export type Loaded = ConstructorParameters<typeof Plugins>[0];

/** The plugin registry over a loaded config, and what its factories build. */
type PluginSet = InstanceType<typeof Plugins>;
type Clock = Awaited<ReturnType<PluginSet["clock"]>>;

/** The UI parts `buildUiParts` makes, as far as `migrate --contract` reads them (the scanner and the close). */
export interface UiPartsLike extends Required<Pick<UiDeps, "land" | "settings" | "commands" | "displayNames" | "tacit" | "skillImprove">> {
  readonly clock: Clock;
  readonly store: FactoryStore;
  readonly db: SqlDriver;
  readonly scanner: EgressScanner;
  readonly pauses: UiPauses;
  readonly migrate: UiMigrate;
  readonly changes: UiDeps["changes"];
  readonly starter: SkillStarter;
  close(): Promise<void>;
}

/** Opens an eval source plugin by name (the Evals card's import). */
type EvalSourceOpen = NonNullable<EvalsWriteDeps["evals"]>["source"]["open"];

/** The status page `startUi` starts (src/ui/server.ts UiServer). */
export interface UiServerLike { readonly address: string; readonly port: number; close(): Promise<void> }
/** What `startUi` takes (src/ui/server.ts ServerDeps), from its own parts. */
export type UiServerDeps = ApiDeps & MigrateDeps & EvalsWriteDeps;

/** What `factory session` builds (src/compose.ts SessionParts), as far as the handler reads it; the rest passes through to `sessionDeps`. */
export interface SessionPartsLike { readonly clock: Clock; close(): Promise<void> }
/** Values only the session functions read: the handler passes them on and reads no field. */
export type SessionActionLike = { readonly cmd: string; readonly id?: string };
export type SessionWhoLike = object;
export type SessionCmdDepsLike = object;

/** The app `build` makes (src/compose.ts Built), as far as `factory status` reads it. */
export interface BuiltApp {
  readonly project: { readonly key: string };
  readonly controller: { run(signal: AbortSignal): Promise<void> };
  readonly worker: { run(signal: AbortSignal, handOver?: AbortSignal): Promise<void> };
  readonly loaded: Loaded;
  readonly clock: Clock;
  readonly store: FactoryStore;
  readonly secrets: Awaited<ReturnType<PluginSet["secrets"]>>;
  close(): Promise<void>;
}

/** The supervisor's end of the IPC channel (src/supervisor.ts DrainChannel). */
export interface DrainChannelLike {
  onDrain(cb: () => void): void;
  acknowledge(): Promise<void>;
  roles?(roles: RoleStates): void;
}

/** The config file's settings (src/core/settings.ts SettingsBase). */
export interface SettingsBase {
  file: Partial<Record<Exclude<SettableKey, (typeof PROJECT_SETTABLE_KEYS)[number]>, unknown>>;
  layers: SettingsLayers;
  max_workers?: number;
}

/** The shared storage plugin (src/interfaces/shared-storage.ts SharedStorage). */
export interface SharedStorage {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
  getRange?(key: string, start: number, end: number): Promise<{ bytes: Uint8Array; size: number } | null>;
}

/** A pause `factory resume` ends (src/resume-cmd.ts ResumablePause). */
export type ResumablePause = "rate_limit" | "forge_auth" | "preflight_access" | "model_stall" | "owner";
/** What `factory resume` and `factory stop` act with (src/resume-cmd.ts ResumeDeps and StopDeps). */
export interface ResumeCall {
  store: FactoryStore;
  /** Who acts, as an ID. */
  actor: string;
  log: Logger;
  refusal: () => Promise<string | null>;
}
/** One command's exit code and printed lines. */
export interface CodeLines { code: number; lines: string[] }

/** The golden shapes of src/golden.ts, restated so this file imports no root module. */
export type GoldenExpect = "should_flag" | "should_pass";
export interface GoldenRate { numerator: number; denominator: number; value: number | null }
export interface GoldenRates { pass_rate: GoldenRate; catch_rate: GoldenRate; false_alarm_rate: GoldenRate }
export interface GoldenStability { replays: number; pass_k: GoldenRate | null; unstable: string[] }
export interface GoldenCaseResult {
  id: string;
  expect: GoldenExpect;
  verdict: "bug" | "pass" | "errored";
  findings: string[];
  input_tokens: number; output_tokens: number; wall_ms: number;
}
export interface GoldenReport extends GoldenStability {
  role: string;
  counts: Record<GoldenExpect, { total: number; completed: number; flagged: number; errored: number }>;
  rates: GoldenRates;
  cases: GoldenCaseResult[];
  totals: Pick<GoldenCaseResult, "input_tokens" | "output_tokens" | "wall_ms">;
  results_file: string;
}
export interface GoldenCompareReport {
  role: string;
  outcome: "pass" | "fail" | "skipped";
  reason: string | null;
  margin: number;
  prompts: string[];
  base: GoldenRates | null;
  head: GoldenRates | null;
  base_stability: GoldenStability | null;
  head_stability: GoldenStability | null;
  record_file: string;
}
/** What a golden replay runs with (src/golden.ts GoldenRunDeps). */
export interface GoldenRunDeps {
  rolesDir: string;
  roles: { get(name: string): RoleDescriptor | null };
  prompt(file: string): Promise<string>;
  resultsDir: string;
  sandbox: Sandbox;
  runner: AgentRunner;
  scanner: EgressScanner;
  clock: Clock;
  config: Pick<LoadedConfig, "repo" | "deny_paths" | "run_timeout_ms" | "agent_git_identity">;
  model_by?: ModelTable;
  signal?: AbortSignal;
}

/**
 * The root functions a command needs, built once by main.ts (src/cli-wiring.ts buildCliWiring). The types are restated
 * from shared and plugin types, so this file imports no root module (no value import, no type query); the builder
 * assigns the root values to these fields, so the compiler checks the two agree.
 */
export interface CliWiring {
  /** The plugin registry over a loaded config. */
  readonly Plugins: typeof Plugins;
  /** The owner check, with no forge call. */
  readonly localAuth: (loaded: Loaded, store: FactoryStore) => Promise<AuthProvider>;
  /** The owner check of a command that asks one: null when `user` may do `action`, else why not. */
  readonly ownerRefusal: (loaded: Loaded, store: FactoryStore, user: UserId, action: AuthAction) => () => Promise<string | null>;
  /** The routine writes, the same core function the routine API calls (`factory routine`). */
  readonly writeRoutine: (
    store: Pick<FactoryStore, "addRoutine" | "getRoutine" | "updateRoutine" | "editRoutine" | "deleteRoutine">,
    w: RoutineWrite, id: string, fields: RoutineFields, user: UserId, now: Date,
  ) => Promise<{ ok: true; routine: Routine } | { ok: false; problem: string }>;
  /** Opens the default store (the stats store) over a loaded config. */
  readonly buildStatsStore: (loaded: Loaded) => Promise<FactoryStore>;
  /** Builds the whole app over a loaded config (status, improve, dev); `signal` stops its loops. */
  readonly build: (loaded: Loaded, opts?: { signal?: AbortSignal }) => Promise<BuiltApp>;
  /** The settings base of a loaded config. */
  readonly settingsBase: (loaded: Loaded) => SettingsBase;
  /** Loads factory.config.json from a root (src/load-config.ts). */
  readonly loadConfig: (
    root?: string,
    opts?: { registry?: Loaded["registry"]; codeRoot?: string | undefined; configFile?: string | undefined; platform?: string | undefined; text?: string },
  ) => Promise<Loaded>;
  /** The project of a local-only repo, with no forge call. */
  readonly localProject: (repo: { owner: string; name: string }) => ProjectRef;
  /** The OS sandbox the selected runners get, probed. */
  readonly sandboxEnforcement: (loaded: Pick<Loaded, "plugins">) => Promise<Record<"reads" | "writes" | "network", { enforced: boolean; why: string }>>;
  /** Adds one schedule once its cadence and action check out (src/core/schedule.ts). */
  readonly addSchedule: (store: Pick<ScheduleStore, "addSchedule">, input: AddScheduleInput, now: Date) => Promise<ScheduleResult>;
  /** Whether the controller queues the daily improve run (`improver.daily_trigger`). */
  readonly dailyTriggerOn: (c: { daily_trigger?: boolean } | undefined) => boolean;
  /** The UI's parts over a loaded config (`ui`, `improve skill`, and `migrate --contract` calls the capability in process). */
  readonly buildUiParts: (loaded: Loaded, opts: { identity: CliIdentity }) => Promise<UiPartsLike>;
  /** The Rules page's skill verdict (`improve skill`). */
  readonly writeSkillVerdict: (d: UiPartsLike, p: UiPauses, body: unknown) => Promise<{ status: number; value: unknown }>;
  /** The parts `factory session` runs on. */
  readonly buildSessionParts: (loaded: Loaded) => Promise<SessionPartsLike>;
  /** The port the status page listens on, from the config file's ui block. */
  readonly uiPort: (ui: Loaded["file"]["ui"]) => number;
  /** The names of the selected intake sources. */
  readonly selectedSources: (plugins: Loaded["plugins"]) => readonly string[];
  /** The migrate passport key step: copies an old passport.key into SF_PASSPORT_KEY, then deletes it (src/impl/secrets/passport-key-step.ts). */
  readonly passportKeyStep: (loaded: Loaded) => {
    readonly name: string;
    pending(): Promise<boolean>;
    run(mode: "status" | "dry-run" | "apply", print: (line: string) => void): Promise<number>;
  };
  /** The health checks of `factory doctor`, without a model call. */
  readonly doctorChecks: (loaded: Loaded) => Promise<Check[]>;
  /** Starts the status page. */
  readonly startUi: (d: UiServerDeps, port: number) => Promise<UiServerLike>;
  /** This host's cleaner over a loaded config (`factory cleanup`). */
  readonly hostCleaner: (loaded: Loaded, store: CleanupStore, clock: Clock) => Promise<{ enabled(): boolean; sweep(o: { dryRun: boolean }): Promise<PassResult> }>;
  /** The printed lines of one sweep. */
  readonly cleanupReport: (r: PassResult, dryRun: boolean) => string[];
  /** `factory interactive` (src/session-cmd.ts). */
  readonly session: {
    readonly SESSION_USAGE: string;
    readonly parseSessionArgs: (args: readonly string[]) => SessionActionLike | { error: string };
    // Method signatures: the real functions take the full shapes, which this file restates only as far as the handler reads.
    runSession(d: SessionCmdDepsLike, a: SessionActionLike): Promise<number>;
    readonly sessionAwake: (loaded: Loaded, clock: Clock) => Promise<KeepAwake>;
    sessionDeps(p: SessionPartsLike, stateDir: string, stop: AbortSignal, who: SessionWhoLike, awake: KeepAwake): SessionCmdDepsLike;
    readonly sessionWho: (loaded: Loaded, env: CliEnvironment) => SessionWhoLike;
  };
  /** `factory dev` (src/supervisor.ts). */
  readonly dev: {
    readonly processChannel: () => DrainChannelLike;
    readonly runDev: (loaded: Loaded, inPlace: (signal: AbortSignal, roles: (roles: RoleStates) => void) => Promise<void>) => Promise<number>;
    readonly runDevChild: (app: BuiltApp, channel: DrainChannelLike, stop: AbortSignal, log: Logger) => Promise<"drained" | "stopped">;
    readonly runRoles: (app: BuiltApp, stop: AbortSignal, o: { log: Logger; report: (roles: RoleStates) => void }) => Promise<void>;
  };
  /** Resolves a repo's project through the forge. */
  readonly resolveProject: (github: Awaited<ReturnType<PluginSet["githubApi"]>>, repo: { owner: string; name: string }) => Promise<ProjectRef>;
  /** The doctor checks (`factory doctor`): the exit code. */
  readonly doctor: (loaded: Loaded, openStore: (l: Loaded) => Promise<FactoryStore>, opts?: { llm?: boolean }) => Promise<number>;
  /** Builds the configured shared storage plugin (`factory plugins`). */
  readonly createPlugin: {
    (registry: Loaded["registry"], kind: "storage", name: string, ctx: PluginSet["base"]): Promise<SharedStorage>;
    (registry: Loaded["registry"], kind: "eval_source", name: string, ctx: PluginSet["base"]): ReturnType<EvalSourceOpen>;
  };
  /** `factory resume` and `factory stop` (src/resume-cmd.ts). */
  readonly resume: {
    readonly RESUME_USAGE: string;
    readonly parseResumeArgs: (args: readonly string[]) => { pauses: ResumablePause[] } | { error: string };
    readonly runResume: (d: ResumeCall, a: { pauses: readonly ResumablePause[] }) => Promise<CodeLines>;
    readonly runStop: (d: ResumeCall) => Promise<CodeLines>;
  };
  /** `factory golden` (src/golden.ts). */
  readonly golden: {
    readonly addCase: (
      deps: { store: FactoryStore; project: ProjectRef; github: { pullDiff(pr: number): Promise<string> }; git?: { rev(ref: string): Promise<string | null>; diff(from: string, to: string): Promise<string>; mergeBase(head: string): Promise<string> }; scanner: EgressScanner; rolesDir: string },
      opts: { pr: string; item?: string; role: string; expect?: string; force?: boolean },
    ) => Promise<{ dir: string; case: { expect: GoldenExpect; outcome: string } }>;
    readonly buildGoldenRunDeps: (p: PluginSet, loaded: Loaded) => Promise<GoldenRunDeps>;
    readonly compareCases: (deps: GoldenRunDeps, opts: { role: string; basePrompt: string; changed: readonly string[] | null; replays?: number }) => Promise<GoldenCompareReport>;
    readonly formatCompare: (r: GoldenCompareReport) => string;
    readonly formatReport: (report: GoldenReport) => string;
    readonly genTriageDrafts: (
      deps: { item(id: string): Promise<{ stage: string; spec: string } | null>; llm: Awaited<ReturnType<PluginSet["llm"]>>; scanner: EgressScanner; draftsDir: string },
      opts: { from: string; force: boolean },
    ) => Promise<{ dir: string; drafts: readonly { persona: string }[] }>;
    readonly parseAddArgs: (args: readonly string[]) => { pr: string; item?: string; role: string; expect?: string; force?: boolean };
    readonly parseCompareArgs: (args: readonly string[]) => { role: string; base: string; since?: string; all: boolean };
    readonly parseGenArgs: (args: readonly string[]) => { from: string; force: boolean };
    readonly parseRunArgs: (args: readonly string[]) => { role: string };
    readonly renderSpec: (item: WorkItem) => string;
    readonly runCases: (deps: GoldenRunDeps, opts: { role: string; prompts?: readonly string[]; ids?: readonly string[]; replays?: number }) => Promise<GoldenReport>;
  };
}

/** What a command is called with: by main.ts, by another command (setup runs settings) or by a test. */
export interface CommandCall {
  /** The name the command was called by (one of its `names`). */
  readonly name: string;
  /** Loads factory.config.json (the --config flag or FACTORY_CONFIG wins); throws on a broken config. */
  load(): Promise<Loaded>;
  /** The full help text, for a command that prints it on a bad argument. */
  readonly usage: string;
  /** What the environment says about the operator; absent: git's user.email in the repo, then the OS user (cliEnvironment). */
  readonly environment?: (root: string) => Promise<CliEnvironment>;
  /** The root wiring (src/cli-wiring.ts), built once by main.ts. */
  readonly wiring: CliWiring;
  /** Opens the configured store; absent: wiring.buildStatsStore. */
  readonly openStore?: (loaded: Loaded) => Promise<FactoryStore>;
  /** Runs one skill eval with the configured plugins (src/skill-evals.ts skillEvalRun, built by main.ts); absent: `eval run` refuses. */
  readonly runSkillEval?: SkillEvalRunFn;
  /** Replays and judges one skill-eval case, storing nothing (src/skill-evals.ts skillEvalTry, built by main.ts); absent: `eval case try` refuses. */
  readonly trySkillEvalCase?: SkillEvalTryFn;
  /** The suite and case authoring rules (src/skill-evals.ts skillEvalAuthoring, built by main.ts); absent: `eval suite` and `eval case` refuse. */
  readonly authoring?: SkillEvalAuthoring;
  /** Grid and compare over stored runs (src/core/skill-eval-compare.ts, passed by main.ts); absent: `eval results --by` and `eval compare` refuse. */
  readonly skillEvalReads?: SkillEvalReads;
}

/** One stored skill-eval run with its figures, as `eval results` prints it. */
export type SkillEvalRunRow = Awaited<ReturnType<FactoryStore["listSkillEvalRuns"]>>[number];

/** `eval run <skill>`'s options, as typed: the replays' model class, the judge's class and replays per case (1 to 10). */
export interface SkillEvalRunOptions {
  model_class?: string;
  judge_model_class?: string;
  replays?: number;
  /** --baseline: the suite with no skill text and no skill folder, stored as `baseline:<folder hash>`; absent unless set. */
  baseline?: boolean;
}

/** One `eval run <skill>`: the stored run, or why nothing was run (no run written). */
export type SkillEvalRunFn = (
  store: FactoryStore, loaded: Loaded, r: { skill: string; created_by: CliIdentity["user"]; signal: AbortSignal } & SkillEvalRunOptions,
) => Promise<{ run: SkillEvalRunRow } | { refused: string }>;

/** One `eval case try <case>`: the tried case's verdict and checks, or why nothing was tried. */
export type SkillEvalTryFn = (
  store: FactoryStore, loaded: Loaded, r: { case_id: string; model_class: string; signal: AbortSignal },
) => Promise<Authored<TriedCase>>;

/**
 * One run in a grid row or a comparison. The shapes of src/core/skill-eval-compare.ts, restated here because the CLI
 * component imports no legacy module; main.ts passes the functions, so the compiler checks the two agree.
 */
export interface SkillEvalRunSummary {
  run_id: string;
  started_at: string;
  status: string;
  skill_version: string | null;
  suite_version: number | null;
  judge_version: string | null;
  factory_version: string | null;
  model_class: string | null;
  judge_model_class: string | null;
  replays: number | null;
  pass_rate: number | null;
  errored: number | null;
}

/**
 * A run's pass@1, pass^k and 95% Wilson interval over its replays: the shape of src/core/skill-eval-stats.ts RunStats,
 * restated here for the same reason as SkillEvalRunSummary.
 */
export interface SkillEvalRunStats {
  replays: number;
  k: number;
  pass_at_1: number | null;
  pass_hat_k: number | null;
  interval: { low: number; high: number } | null;
}

/** One stored replay verdict of a run, as stats and compare take it. */
interface SkillEvalVerdictRow {
  case_id: string;
  verdict: string;
}

/** Grid, compare and run stats, the same functions the read routes call. */
export interface SkillEvalReads {
  /** A run's stats from its stored verdicts (src/core/skill-eval-stats.ts runStats). */
  stats(verdicts: readonly SkillEvalVerdictRow[]): SkillEvalRunStats;
  /** One row per (skill version, model class) from its newest run; runs with no figures left out. */
  grid(runs: readonly SkillEvalRunRow[]): SkillEvalRunSummary[];
  /**
   * b against a, paired case by case from both runs' stored verdicts: wins, losses, ties, the sign-test p, the mean
   * case difference with its paired 95% interval and the verdict; every figure null when the runs are not comparable
   * (different suite or judge versions, or one with none recorded: `reason` says which).
   */
  compare(a: SkillEvalRunRow, b: SkillEvalRunRow, replays: { a: readonly SkillEvalVerdictRow[]; b: readonly SkillEvalVerdictRow[] }): {
    a: SkillEvalRunSummary; b: SkillEvalRunSummary; comparable: boolean; reason: string | null;
    paired: number | null; wins: number | null; losses: number | null; ties: number | null; p_value: number | null;
    mean_difference: number | null; interval: { low: number; high: number } | null; verdict: "better" | "worse" | "within noise" | null;
  };
}

/** What a command runs with: its call, plus the CLI identity and the store, built once here for every command. */
export interface CommandContext extends CommandCall {  /**
   * The CLI identity the command acts as (issue #318): `cli_user`, else local:<git user.email>, else local:<OS user>,
   * else local:anonymous. Throws on a `cli_user` that is no user ID.
   */
  identity(): Promise<CliIdentity>;
  /** Runs `fn` with the configured store open and migrated (its db folder made first); closes the store after. */
  withStore<T>(fn: (store: FactoryStore, loaded: Loaded) => Promise<T>): Promise<T>;
}

export interface CommandDescriptor {
  readonly kind: "command";
  /** The words that call it; the first is its name. */
  readonly names: readonly string[];
  /** Its block of the help text, every line indented by two spaces. */
  readonly usage: string;
  run(args: readonly string[], call: CommandCall): Promise<number>;
}

export const COMMAND_FILE = /\.command\.(?:ts|js)$/;

export function defineCommand(d: Omit<CommandDescriptor, "kind" | "run"> & { run(args: readonly string[], ctx: CommandContext): Promise<number> }): CommandDescriptor {
  if (d.names.length === 0) throw new Error("a command needs at least one name");
  return { kind: "command", names: d.names, usage: d.usage, run: (args, call) => d.run(args, commandContext(call)) };
}

/** The context of `call`: identity() and withStore(fn) over its config, which each loads afresh (setup rewrites it). */
function commandContext(call: CommandCall): CommandContext {
  return {
    ...call,
    identity: async () => loadedIdentity(await call.load(), call.environment),
    async withStore(fn) {
      const loaded = await call.load();
      await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
      const store = await (call.openStore ?? call.wiring.buildStatsStore)(loaded);
      try {
        await store.migrate();
        return await fn(store, loaded);
      } finally {
        await store.close();
      }
    },
  };
}
