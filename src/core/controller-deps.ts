// What the controller role is built from (moved out of the legacy controller, RFC 0015 M5): the legacy plugin
// interfaces it is given, and the forge budget it reports. It goes with FactoryStore and the other legacy
// interfaces (M11).

import type { CoordinatorLimitAlert } from "./alarms.js";
import type { FactoryConfig } from "../shared/config-types.js";
import type { SyncFences, TickLease } from "./lease.js";
import { type Logger, errorText } from "./log.js";
import { type CheckPageStore, type RoutineRunStore, queueRoutineRun, runDueCheckPages } from "./check-page.js";
import { type CheckpointStore, checkpointAnswer, runDueSchedules } from "./schedule.js";
import { type Schedule, type ScheduleRun } from "../shared/stores/schedule.js";
import type { LiveSettings } from "./settings.js"; import type { LearnedSettingsSource } from "../shared/settings-values.js";
import type { Timestamp, WorkItem, WorkItemId } from "../shared/types.js";
import type { AuthAction, AuthDecision, AuthProvider } from "../shared/auth-provider.js";
import type { Clock } from "../interfaces/clock.js";
import type { Computer } from "../interfaces/computer.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import { type GoldenMergeGate, type MergeGateParts, goldenMergeGate } from "../controller/golden-gate/merge-gate.js";
import { type GoldenPlugins, type GoldenRunDeps, buildGoldenRunDeps, runCases } from "../golden.js";
import { fillPrompt } from "../load-config.js";
import { goldenConfig } from "./config.js";
import { isGatePath } from "./improver.js";
import { ROLES_DIR } from "../runtime/index.js";
import { join } from "node:path";
import type { Forge } from "../shared/forge.js";
import type { LLMProvider } from "../shared/llm-provider.js";
import type { NetworkProbe } from "../interfaces/network-probe.js";
import type { ScheduleAction } from "../interfaces/schedule-action.js";
import type { Sandbox } from "../shared/sandbox.js";
import type { SourceAdapter } from "../shared/source-adapter.js";
import type { TacitLedger } from "../interfaces/tacit-ledger.js";
import type { ChildRestart } from "../shared/updater.js";

export interface ControllerDeps {
  store: FactoryStore;
  /**
   * The configured sources (`plugins.source`), at most one per source type (design 2026-11-01). Each item's
   * comments, mark-seen, status and close go to the adapter of its own source type. Give `sources`, or `source`
   * for exactly one.
   */
  sources?: readonly SourceAdapter[];
  /** One source: the same as `sources: [source]`. */
  source?: SourceAdapter;
  /**
   * The forge (`plugins.forge`, issue #273): every PR event and PR fact is read from it, and every PR comment and
   * PR status goes through it, whatever source the item came from. Absent or null: no PR is read or written; a PR
   * comment or status then goes to the item's own source.
   */
  forge?: Forge | null;
  /**
   * Reads change refs (reverts, fix-forwards) when no forge is selected: compose gives the local forge, built through
   * the registry but not selected (docs/plugins/forge.md). Ignored when `forge` is given: the forge reads its own.
   */
  links?: Pick<Forge, "parseLinks">;
  /**
   * Resolves and authorizes every person's command, whatever its origin (forge comment, Slack, CLI, dashboard):
   * compose gives the owner check (`OwnerAuth`, src/core/authorize.ts) under the audit of every decision.
   */
  auth: AuthProvider;
  /**
   * The controller's automatic steps (auto mode's spec approvals and merges) authorized under its service passport
   * (RFC 0015 §8, `service:controller`), audited there. Absent (no Identity: tests, a startup check): allowed.
   */
  service_auth?: (action: AuthAction, resource: { project: string; item: string }) => Promise<AuthDecision>;
  /**
   * Outbound's deliveries authorized under its service passport (RFC 0015 §8, `service:outbound`): `use_tool` on
   * each target, audited there. Absent (no Identity: tests, a startup check): allowed, under no passport.
   */
  outbound_auth?: (project: string, target: string) => Promise<{ passport_id: string; decision: AuthDecision }>;
  clock: Clock;
  config: FactoryConfig;
  log: Logger;
  /** G5: the last-attempt comment carries run output, so it is scanned before it is posted. */
  scanner: EgressScanner;
  /** This replica's id, recorded where this replica acts (the sync lease is the role's, src/runtime/roles). */
  replica_id?: string;
  /**
   * This machine's git host (design 10-event-driven, Git destinations): `id` (the state dir's `host-id`) names the
   * factory repo writes this controller records (`git:<id>:…`); `flush_all`: it flushes every host's git destinations
   * (a SQLite store: one machine), else only its own id's. Absent (tests, one process): id `local`, every host's.
   */
  git_host?: { readonly id: string; readonly flush_all: boolean };
  /**
   * Suggests a command for a plain-language comment (design §4). Absent: plain comments get no reply. The
   * controller's state decisions never use it.
   */
  llm?: LLMProvider;
  /**
   * The owner's desktop for a confirmed `computer run` held write's goal run (design 05-computer-use): the selected
   * Computer plugin (null with plugins.computer left out) and computer.banks, built once by compose.ts build(). The
   * goal run's model is `llm`. Absent: a goal run refuses, naming plugins.computer.
   */
  computer?: { computer: Computer | null; banks: readonly string[] };
  /**
   * The network pause's probe (design §5 Restarts). Absent: nothing can be asked, so the pause ends at its first
   * probe time, as a stall pause does with no LLM provider.
   */
  network_probe?: NetworkProbe;
  /** The learned settings layer (StoredLearnedSettings, src/core/learned-settings.ts), written by the daily improve run. Absent: none. */
  learned?: LearnedSettingsSource;
  /**
   * The live settings (design 2026-11-03): refreshed at the start of each tick and of each public tick step, so
   * a retry, attempt or loop change applies at the next decision and a poll, tick or lease change at the next
   * tick. Absent: `config`, fixed.
   */
  settings?: LiveSettings;
  /**
   * The repeated-failure rule (issue #167, design 05-restarts): two task failures in a row in one step with the
   * same code and detail line block the item with `repeated_failure`. Absent or true: on. False: off, and the step
   * retries up to max_attempts.
   */
  repeated_failure_rule?: boolean;
  /**
   * The sandbox the worker pool uses (design §5 Merge check): the controller only fetches through it and runs
   * its read-only merge check. Absent, or without fetchBranch and mergeCheck: no local merge check.
   */
  sandbox?: Sandbox;
  /**
   * The supervisor's restart list on this host (design 05-alarms), read by the alarm step each poll. Absent: no
   * restart alarm (in-place or none updater, or a test).
   */
  restarts?: () => Promise<readonly ChildRestart[]>;
  /**
   * The sync lease (design 05-coordination), shared with inbound, which polls under it: only its holder delivers
   * the synced type's outbox rows. Absent or null: nothing is leased.
   */
  sync?: TickLease | null;
  /** The fence rules over `sync` (one copy, built with it by the controller role), read by the sync unit and outbound. */
  fences?: SyncFences;
  /**
   * Reads the shared forge budget (`forge_budget`) into the forge client, at most once per tick (design 05-sources,
   * call budget), so every replica's optional reads see the last response any replica got. Called before each
   * tick's optional reads. Absent: the client's own responses only.
   */
  refresh_forge_budget?: () => Promise<void>;
  /**
   * The environment the red-main check runs the install command and the checks in on the base tip after an automatic
   * merge (design 03-risk), as the worker's checks get it. Absent: an empty environment.
   */
  check_env?: Readonly<Record<string, string>>;
  /**
   * Which of `names` (top-level entries such as `README.md`, `bin`) exist in the repo's base checkout: the merge
   * reply's run hint when no `repo.restart_command` is set (design 04-gate-commands, restart). Absent: none found.
   */
  repo_entries?: (names: readonly string[]) => Promise<string[]>;
  /**
   * The golden gate on a merge (design 06-measurement, eval on change): the replay action the local merge waits on
   * before its merge, and its read of the stored verdicts. Absent: no `golden` block in factory.config.json, the gate is off.
   */
  golden?: GoldenMergeGate | undefined;
  /**
   * The owner's tacit ledger (`plugins.tacit`, issue #570): a `/revise`, a `/reject` and a `changes` verdict each
   * record one capture intent, keyed by the command's comment ID, that outbound delivers to it. Absent, or not
   * `enabled` (the `none` plugin): nothing is captured and no intent recorded.
   */
  tacit?: TacitLedger;
  /**
   * The selected ScheduleAction (`plugins.schedule_action`, design 08-schedules), bound by compose to the store's
   * claim pass (scheduledAction). Absent: the schedule unit claims nothing, so a due occurrence stays unclaimed
   * until an action is selected.
   */
  schedule_action?: ScheduledAction;
  /** The coordinator cycle (design 05-coordinator), bound by the coordinator unit to its ports. Absent: no cycle runs. */
  coordinator?: (ports: CoordinatorPorts) => { tick(): Promise<unknown> };
}

/**
 * What the controller unit binds for the coordinator cycle: the live settings, the waiting items, the existing local
 * merge and the daily limit's owner question.
 */
export interface CoordinatorPorts {
  /** Read at each tick: the `coordinator` switch, `auto_merge_max_tier` and `spend.coordinator_daily_usd`. */
  settings(): Promise<{ on: boolean; max_tier: number; daily_usd: number }>;
  /**
   * Stores the UTC day's one owner question at the daily limit (coordinatorLimitAlert, design 06-spend): the unit scans
   * its text as UI text and commits it through the kernel's `alert` write, deduped for `dedupe_ms`.
   */
  limitReached(q: CoordinatorLimitAlert): Promise<void>;
  /** The items waiting for a merge, of any source. */
  waiting(): Promise<readonly WorkItem[]>;
  /** The existing local merge as auto mode runs it, keyed on `key`: the refusal, or null when the change is queued. */
  merge(id: WorkItemId, key: string): Promise<string | null>;
}

/** A ScheduleAction bound to the store's claim pass: what the schedule unit calls with each tick's time. */
export interface ScheduledAction {
  /**
   * Claims the occurrences due at `now` and runs the action once per fired one; returns the fired runs. `tick_ms`,
   * the controller's tick period, is how late a `skip` schedule's claim may be before it is skipped.
   */
  fireDue(now: Date, tick_ms?: number): Promise<ScheduleRun[]>;
}

/** The Check a page route's queue (design 08-schedules): queues the routine run of a schedule's slot in `project`. */
export const routineQueue = (store: RoutineRunStore, project: string) => (schedule_id: string, slot: string) => queueRoutineRun(store, project, schedule_id, slot);

/**
 * Binds `action` to `store`'s claims (design 08-schedules): each pass claims the schedules due at the time it is
 * given (runDueSchedules, no clock read), then the Check a page rows due then, planned by the routine planner
 * (runDueCheckPages), runs the action once per fired occurrence in claim order, then ends the
 * run, whether the action returned or threw (a throw is logged), so a failed action never leaves the schedule
 * refusing its next occurrences. Then each occurrence held at a checkpoint gets its answer from its item in
 * `project` (filed on the first pass that sees it): approved, the cap is raised and it runs as above; rejected, its
 * row ends `rejected`. Safe on several replicas and safe to run twice: a lost or repeated claim fires nothing.
 */
export function scheduledAction(store: CheckpointStore & CheckPageStore, action: ScheduleAction, log: Logger, project: string): ScheduledAction {
  const runOnce = async (schedule: Schedule, run: ScheduleRun, running_since: Timestamp | null) => {
    try {
      await action.run(schedule, run.occurrence_at);
    } catch (err) {
      log.warn("schedule action failed", { schedule_id: run.schedule_id, occurrence_at: run.occurrence_at, error: errorText(err) });
    } finally {
      if (running_since !== null) await store.endScheduleRun(schedule.id, running_since);
    }
  };
  return {
    async fireDue(now, tick_ms) {
      const fired = [...(await runDueSchedules(store, now, { tick_ms })).fired, ...(await runDueCheckPages(store, now, project)).filter((r) => r.outcome === "fired")];
      const held = await store.listHeldScheduleRuns();
      if (fired.length === 0 && held.length === 0) return fired;
      // The claim set `running_since` (a Check a page claim never does); the stored row carries it, and endScheduleRun
      // clears it only while it still holds.
      const byId = new Map([...(await store.listSchedules()), ...(await store.listCheckPages())].map((s) => [s.id, s]));
      for (const run of fired) {
        const schedule = byId.get(run.schedule_id);
        if (schedule) await runOnce(schedule, run, schedule.running_since);
      }
      for (const run of held) {
        const schedule = byId.get(run.schedule_id);
        if (!schedule) continue;
        const a = await checkpointAnswer(store, project, schedule, run);
        if (a.answer === "rejected") await store.rejectHeldScheduleRun(schedule.id, run.occurrence_at);
        if (a.answer !== "approved") continue;
        const since = await store.resumeHeldScheduleRun(schedule.id, run.occurrence_at, a.token_cap);
        if (since !== null) await runOnce({ ...schedule, token_cap: a.token_cap, running_since: since }, run, since);
      }
      return fired;
    },
  };
}

/**
 * The local merge's golden gate (ControllerDeps.golden; design 06-measurement, eval on change), or undefined with no
 * `golden` block in factory.config.json (the gate off). A replay runs on golden run's parts (buildGoldenRunDeps, as
 * `factory golden run`), built on the first replay; a changed prompt file's text on the branch, filled as at load,
 * replaces the base's. Each changed file is read on the branch through the sandbox; with no way to read it, nothing.
 */
export function goldenGate(
  p: GoldenPlugins,
  loaded: Parameters<typeof buildGoldenRunDeps>[1] & { file: unknown },
  store: MergeGateParts["store"],
  sandbox: Pick<Sandbox, "readLocalFile">,
): GoldenMergeGate | undefined {
  const golden = goldenConfig(loaded.file);
  if (golden === null) return undefined;
  const fill = (text: string) => fillPrompt(text, loaded.config.repo, loaded.plugins.forge ?? "local", loaded.config.toolchain);
  let built: Promise<GoldenRunDeps> | undefined;
  const replay: MergeGateParts["replay"] = async (role, ids, replays, prompts) => {
    const d = await (built ??= buildGoldenRunDeps(p, loaded));
    return runCases({ ...d, prompt: async (f) => (prompts[f] === undefined ? d.prompt(f) : fill(prompts[f])) }, { role, ids, replays });
  };
  const read = async (branch: string, path: string) => (await sandbox.readLocalFile?.({ repo: loaded.config.repo.path, ref: branch, path }))?.text ?? null;
  return goldenMergeGate({ golden, rolesDir: join(loaded.root, ROLES_DIR), store, isGatePath, read, replay });
}
