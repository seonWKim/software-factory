// The factory config's shapes (factory.config.json, design 06-settings), as every component reads them. Pure types;
// src/core/config.ts and src/load-config.ts load and check the file.

import type { GateEntry } from "./checks.js";
import type { UiCheck } from "./ui-check.js";
import type { Dials } from "./policy.js";
import type { SettingsLayers } from "./settings-values.js";
import type { CoordinationSettings } from "./stores/coordination.js";
import type { ProjectRef } from "./project.js";
import type { RunKind, VerdictSeverity } from "./types.js";

/**
 * One `path_companions` entry of factory.config.json: when `files_to_change` names `when` (and each `with` path),
 * also allow `also`; `reason` says why in the spec's applied defaults.
 */
export interface PathCompanion {
  /** A repo-relative path; one ending in `/` names a folder. */
  when: string;
  /** Repo-relative paths added to `allowed_paths`, at least one; a path ending in `/` names a folder. */
  also: string[];
  /** More paths `files_to_change` must also name for the entry to apply, matched like `when`. Absent: `when` alone. */
  with?: string[];
  /** Why the change needs `also`; the spec notes "Added by companion rule: <reason>" under its applied defaults. */
  reason?: string;
}

/** A checked context: its name, its real path (symlinks resolved) and whether the config turns it on. */
export interface ContextEntry { name: string; path: string; enabled: boolean }

/**
 * The `stats` key of factory.config.json (design §6 Measurement). Read only by `factory stats`; it changes
 * no dial. Every weight is required (non-negative number); `min_sample` is an integer ≥ 1, default 10.
 */
export interface StatsConfig {
  /** Feedback weight per `/verdict` severity. */
  weights: Record<VerdictSeverity, number>;
  /** A tier with fewer closed items than this shows no rate. */
  min_sample: number;
}

/**
 * Runtime config for core code. Built by the composition root; core never reads env or files itself.
 * `project` is the configured repo resolved through the forge at startup (design 2026-11-01): every write
 * and lookup uses its key, every comment and log line its label.
 */
export interface FactoryConfig extends LoadedConfig {
  project: ProjectRef;
  /**
   * Broker tools granted to agent runs, per run kind: `tool_grants` from factory.config.json, checked at startup
   * against the broker (`toolGrantsConfig`), or the runtime `tool_grants` setting in force (LiveSettings' view, design
   * 08-settings). Absent: no run gets a tool; a kind with no entry gets none either.
   */
  tool_grants?: ToolGrants;
}

/** The run kinds `tool_grants` may name: every kind a worker or the controller records, but `interactive`. */
export const GRANT_RUN_KINDS = ["triage", "implement", "review", "update", "resolve", "manual"] as const satisfies readonly RunKind[];

export type GrantRunKind = (typeof GRANT_RUN_KINDS)[number];

/** Checked `tool_grants`: read-only broker tool names and pack entry names per run kind. */
export type ToolGrants = Partial<Record<GrantRunKind, readonly string[]>>;

/**
 * The config as loaded from factory.config.json, before startup resolves the configured repo to its project
 * key. `settings.projects` is still keyed by `owner/name` here; the composition root re-keys it.
 */
export interface LoadedConfig {
  /**
   * `install_command` and `test_command`: argv (no shell) of the gate commands. Defaults ["npm", "ci"] and
   * ["npm", "test"]. `install_commands`: gate entries (GateEntry: an argv, or `{ dir, argv }` run in that folder) run in
   * order in place of `install_command` (installStep). `check_commands`: the pre-push checks, gate entries run in order before every push
   * (design §4): the implement run before push (and in its merge-conflict step), the update run on the merged
   * branch, the resolve run after install. Absent: `[test_command]` (checkCommands in src/core/checks.ts).
   * `ui_check`: the UI check (design §4), run only by the merge-check run, after the install command and the checks,
   * on a merged result that changes a path under one of its `paths` prefixes. Absent: off. `restart_command`: argv
   * the restart run runs in the base checkout (design 04-gate-commands, restart); absent: no Restart app, off. `health_command`: argv the restart run retries after it until it exits 0; absent: no check. `test_selection`: the test files a build's checks and the merge check run (src/core/test-selection.ts); absent: the full test command. `full_suite_every_merges`, `full_suite_max_wait_minutes`: when the full check list runs on the base tip after merges (design 03-risk, batched full suite); absent: 10 and 60. `check_tz`: the IANA zone every merge-check command gets as TZ (checkTzConfig); absent: off. */
  repo: {
    owner: string;
    name: string;
    path: string;
    base_branch: string;
    install_command: string[];
    install_commands?: GateEntry[];
    test_command: string[];
    check_commands?: GateEntry[];
    ui_check?: UiCheck; check_tz?: string; restart_command?: string[]; health_command?: string[]; test_selection?: { hubs: string[]; always: string[]; full: string[] };
    full_suite_every_merges?: number; full_suite_max_wait_minutes?: number;
  };
  /**
   * True when config selects no forge plugin (design 05-sources, Local startup; set by the composition root from
   * the plugin selection, never a config key): no forge credential, repo lookup or origin fetch, the base is the
   * factory repo's local `refs/heads/<base_branch>`, branches stay local and a human merges with `factory merge`.
   * Absent: a forge plugin is selected, everything as before.
   */
  local_only?: true;
  intake_label: string;
  /** Status labels are this prefix plus a fixed suffix, e.g. "sf: needs approval". Default "sf: ". */
  status_label_prefix: string;
  /** Factory PR branches are `${branch_prefix}${work_item_id}`. The broker pushes nowhere else. */
  branch_prefix: string;
  dials: Dials;
  /**
   * The per-project gate settings in layers: max_attempts, max_diff_lines, max_diff_files, budgets, floors
   * (design 2026-11-01). Read only through settingsFor / settingValues (src/core/settings.ts), never directly.
   */
  settings: SettingsLayers;
  max_loops: number;
  /**
   * Split phases (design 2026-11-01): when true, a phase's spec needs no `/approve` of its own, since the owner
   * approved the split on the parent. Live setting (`settings set phases_auto_approve true`). Absent: false.
   */
  phases_auto_approve?: boolean;
  /** Infra failures (lease loss, timeout, exception) of one step before it blocks on a human. Default 3. */
  max_restart: number;
  /** First automatic retry waits this long; each next one twice as long. Default 60000. */
  retry_base_ms: number;
  /** Cap on a retry wait, and the pause after a rate limit with no reset time. Default 1800000. */
  retry_max_ms: number;
  /**
   * How long a forge 401/403 pauses implement-type claims (design §5 Restarts). Absent: `retry_max_ms`.
   */
  auth_pause_ms?: number;
  /** Stall detection (design §5 Restarts): a run with no model output this long, no tool call open, ends `stalled`. Absent: STALL_DEFAULTS.stall_ms. */
  stall_ms?: number;
  /**
   * First-output limit (design §5 Restarts, issue #215): an agent run whose model produces no output within
   * this long of the start ends `stalled`. Settable live. Absent: STALL_DEFAULTS.first_output_ms (180000).
   */
  first_output_ms?: number;
  /** Minutes with no model output before the alarm check counts a run as stalled. Settable live. Absent: STALL_DEFAULTS.stall_minutes (20). */
  stall_minutes?: number;
  /** How often a stall pause probes the cheap model; a failed probe moves the pause this much later. Absent: 600000. */
  probe_interval_ms?: number;
  /**
   * The alarm step (design 05-alarms): matching runs on distinct items (and zero-token agent runs in a row) that
   * raise an alert, the minutes they are counted over, and the child restarts within 30 minutes that raise one.
   * Settable live. Absent: ALARM_DEFAULTS.
   */
  alarm_repeat_count?: number;
  alarm_window_minutes?: number;
  alarm_restart_count?: number;
  /**
   * The most times the gate hooks' Stop hook sends an implement run's agent back in one run (design §4, issue
   * #302); the next stop is allowed. A positive integer. Absent: AGENT_STOP_CHECKS_DEFAULT (3).
   */
  agent_stop_checks?: number;
  lease_ms: number;
  heartbeat_ms: number;
  tick_ms: number;
  poll_interval_ms: number;
  run_timeout_ms: number;
  /**
   * `retention` (design 08-retention): days kept per class of operational rows; 0 keeps a class forever. File-only. `raw_records_days` is inbound's raw records (the old top-level `inbox_retention_days`, still read).
   */
  retention: RetentionDays;
  activity?: { readonly retention_days: number; readonly skip_hosts: readonly string[]; readonly allow_hosts: readonly string[] }; // design 08-activity, src/activity/config.ts; absent: ACTIVITY_DEFAULTS
  /**
   * `outbound.batching` (RFC 0015 §15.1): each destination kind's batching policy (outbound's BatchingPolicy), `*`
   * for the rest. Empty: `auto`. Parsed by outbound's `batchingPolicies`; core imports no component.
   */
  outbound_batching: Readonly<Record<string, { readonly mode: "auto" | "commit" | "fixed"; readonly debounce_ms: number; readonly max_wait_ms: number; readonly max_messages: number }>>;
  /**
   * `merge_queue.depth` (RFC 0015 §7 Merge queue): how many entries from the head are checked at once, each on the
   * base plus the entries ahead of it. 1 to 10; solo default 1, enterprise typically 2.
   */
  merge_queue_depth: number;
  /**
   * `merge_queue.push_base` (design 05-sources, Local items): with no forge selected, a local merge pushes the local
   * base to the factory repo's origin through the `local` forge. Off (absent) by default; no origin, no push.
   */
  merge_queue_push_base?: boolean;
  /**
   * `hooks` (RFC 0015 §15.2, design 10-event-driven): the hook names the owner enabled, each a discovered
   * `*.hook.ts`. A PR-only key, checked at startup. Absent or empty: no hook runs, solo or enterprise.
   */
  hooks?: readonly string[];
  /**
   * `packs.auto_approve_read_only` (design 11-packs): a read-only pack entry with no credential needs no approval
   * of its own. A PR-only key; absent or false (the default): every pack entry needs the owner's approval.
   */
  packs_auto_approve_read_only?: boolean;
  /** Worker loops in one `dev` or `worker` process (architecture §4). An integer of 0 or more (0: none claims); default 1. */
  workers: number;
  /**
   * Worker slots in one process, the most `workers` can be raised to live (`factory settings set workers`).
   * Sizes the supervisor's worker index block. An integer of at least `workers`; absent: `workers`.
   */
  max_workers?: number;
  /** Paths agent runs may never read (G3/G4). Absolute. */
  deny_paths: string[];
  agent_git_identity: { name: string; email: string };
  /** Finished items a tier needs before budget suggestions come from its history. Absent: 10. */
  budget_min_sample?: number;
  /**
   * Coordination (design §5, 2026-11-03): `max_coordination_cost`, `hotspot_paths`, `hotspot_weight`,
   * `mechanical_paths` and `mechanical_weight` (issue #297), `hold_policy` and `hotspot_mode` (issue #314),
   * `conflict_window_days` (design 05-dependencies) from factory.config.json, checked at load by
   * `coordinationConfig` and passed in by compose.ts. Absent: DEFAULT_COORDINATION.
   */
  coordination?: CoordinationSettings;
  /**
   * Path companions (design 04-triage.md, issue #224): `path_companions` from factory.config.json, checked at
   * load by `pathCompanionsConfig` (src/core/companions.ts). The triage branch adds each `also` path to an
   * answer's `allowed_paths` when its `files_to_change` names the `when` path. Absent: none.
   */
  path_companions?: PathCompanion[];
  /**
   * The project's toolchain (design 05-sandbox.md, issue #334): `toolchain` from factory.config.json, checked at
   * load by compose.ts (`toolchainConfig`). Absent: no warm step, no readable cache and no extra agent env, so
   * every run is exactly as before the block existed.
   */
  toolchain?: ToolchainConfig;
  /**
   * Read-only input folders (design 05-sandbox.md): `read_only_inputs` from factory.config.json, checked at load by
   * compose.ts (`readOnlyInputsConfig`) with the caches' rules: absolute, normalized, none overlapping a denied
   * path. The agents may read them and never write them. Absent: no input folder, every run as before the key.
   */
  read_only_inputs?: readonly string[];
  contexts?: readonly ContextEntry[]; // the file's checked `contexts` (design 08-contexts); triage and implement runs mount the enabled ones read-only (05-sandbox.md)
  improver?: ImproverConfig; // improver.max_proposals, .schedule, distill.min_cases (design 07, improverConfig); absent: IMPROVER_DEFAULTS
}

/**
 * The checked `toolchain` block. `caches`: absolute, normalized folders (a leading `~` taken against the owner's
 * HOME) the agent may read and never write; none overlaps a denied path. `env`: non-secret entries added to the
 * agent's environment (G1 checks on key and value). `warm_command`: argv the worker runs before the agent, with
 * the network and no credential; absent in the file: `repo.install_command`.
 */
export interface ToolchainConfig {
  caches: readonly string[];
  env: Readonly<Record<string, string>>;
  warm_command: readonly string[];
}

/**
 * Days kept per class of operational rows (design 08-retention): the controller's daily pass keeps the first three,
 * inbound's `prune` tick `raw_records_days`.
 */
export interface RetentionDays {
  readonly outbox_days: number;
  readonly commands_days: number;
  readonly records_days: number;
  readonly raw_records_days: number;
}

export interface Prompts {
  triage: string;
  implement: string;
  review: string;
  resolve?: string; // prompts/resolve.md; absent when the file is missing: a resolve run then fails with `prompt_missing`
  "review-confirm"?: string; // prompts/review-confirm.md (design 04-agents); absent: each confirm step fails and its finding stays
  improve?: string; // prompts/improve.md, the improve run's system prompt (design §7); absent: the improve run asks no model
  judge?: string; routine?: string; // prompts/judge.md (design 04-split-specs) and prompts/routine.md; absent: a judge or routine run fails with `prompt_missing` (a goal split then goes on unjudged)
}

/** When the improve run proposes: only in the daily run, in every improve run, or never (default: each proposal costs two golden replays). */
export const IMPROVER_SCHEDULES = ["daily", "every_run", "off"] as const;

export type ImproverSchedule = (typeof IMPROVER_SCHEDULES)[number];

export interface ImproverConfig {
  /** At most this many proposals per improve run (largest groups first); the rest are skipped with `proposal_cap`. */
  max_proposals: number;
  schedule: ImproverSchedule;
  /** A group with fewer failed runs than this stays `watching`: recorded, no draft, no replay. */
  min_cases: number;
  /**
   * Whether the controller queues the daily improve run itself (design 07-self-improvement); unset means on. Off
   * turns off only that daily step, so an `improve` schedule owns the daily run; the failure-count trigger stays.
   */
  daily_trigger?: boolean;
}
