import type { Budgets } from "../shared/budget.js";
import { ALARM_DEFAULTS, STALL_DEFAULTS, coordinationProblems, toolGrantsShape } from "./config.js"; import { type FactoryConfig } from "../shared/config-types.js";
import { DEFAULT_COORDINATION, parseHoldPolicy } from "./coordination.js"; 
import { DEFAULT_HOTSPOT_THRESHOLD } from "./hotspots.js";
import { errorText, type Logger } from "../shared/log.js";
import { parseMessageStyle, withMessageStyle } from "./message-style.js";
import { parseNoticeKinds, parseNotifyChannels, quietHoursSetting } from "./notifications.js"; import { NOTICE_KINDS } from "../shared/stores/notifications.js";
import { DEFAULT_MODEL_BY, MODEL_RUN_KINDS, type ModelNames, type ModelTable, TIER_KEYS, parseModelBy, parseModels } from "../shared/model-choice.js";
import { usdBudget } from "./spend.js"; import { fewOrdinaryPaths, gatePathsOnly, testPathsOnly } from "./auto-grant.js";
import type { RunKind, Tier } from "../shared/types.js";
import type { SettingOverride } from "../interfaces/factory-store.js";
import maxRestart from "../controller/settings/max-restart.setting.js"; import retryBase from "../controller/settings/retry-base-ms.setting.js"; import retryMax from "../controller/settings/retry-max-ms.setting.js"; import summaryMorning from "../controller/settings/summary-morning-time.setting.js"; import summaryEvening from "../controller/settings/summary-evening-time.setting.js"; import suggestMax from "../controller/settings/suggestions-max-per-run.setting.js"; import suggestDays from "../controller/settings/suggestions-window-days.setting.js"; import hostSwapPct from "../controller/settings/host-swap-limit-pct.setting.js"; import hostSwapSamples from "../controller/settings/host-swap-samples.setting.js"; import hostProcessGb from "../controller/settings/host-process-limit-gb.setting.js"; import hostGrowthGb from "../controller/settings/host-process-growth-gb-per-day.setting.js"; import hostRetention from "../controller/settings/host-samples-retention-days.setting.js"; import sessionIdle from "../controller/settings/session-idle-hours.setting.js"; import coordinatorDaily from "../controller/settings/spend-coordinator-daily-usd.setting.js"; import permissionMode from "../controller/settings/permission-mode.setting.js"; import { PERMISSION_MODES } from "../shared/stores/permission-mode.js";
import lease from "../worker/settings/lease-ms.setting.js"; import runTimeout from "../worker/settings/run-timeout-ms.setting.js"; import { AGENT_STOP_CHECK_MS_DEFAULT } from "./config.js";
import { isRecord } from "../shared/is-record.js"; import { parseContextsEnabled } from "./contexts.js"; import { parseContextsSetting } from "../controller/settings/contexts.setting.js"; import stepsHosts, { parseStepsHosts } from "../controller/settings/activity-steps-hosts.setting.js"; import stepsScope, { parseStepsScope } from "../controller/settings/activity-steps-scope.setting.js"; import appearance, { parseAppearance } from "../controller/settings/appearance.setting.js"; import { parsePermissionWindow } from "../controller/settings/permission-window.setting.js"; 
import type { Floor } from "../shared/policy.js"; import { PROJECT_SETTING_KEYS, type ProjectSettingKey, type ProjectSettings, loosening } from "../shared/project-settings.js"; import { BUILT_IN_SETTINGS, type EffectiveSettings, type SettingsLayers, globalSettings } from "../shared/settings-values.js"; import { AUTO_MERGE_TIER_MAX, GATE_SETTABLE_KEYS, type IgnoredOverride, MODES, type Mode, PROJECT_SETTABLE_KEYS, type ProjectSettableKey, type ResolvedSetting, type ResolvedSettings, SETTABLE_KEYS, type SettableKey, type SettableValues } from "../shared/settings-keys.js";

// Per-project settings in layers (design 2026-11-01, "Settings resolve in layers"). Pure: the parse and
// gate checks run once at config load; settingsFor resolves one project's effective values on each read.
//
// Order, first hit wins: learned value → project override → `defaults` (or the same key at top level) →
// built-in default. Every per-project key is a gate: a project override may only tighten it against the global
// value (`defaults`, else built-in), and a learned value against the project override, else the global value.

/** One line per key: `max_attempts = 3 (defaults)`. What doctor and the status page show. */
export function describeSettings(s: EffectiveSettings): string[] {
  return PROJECT_SETTING_KEYS.map((k) => `${k} = ${formatValue(k, s[k].value)} (${s[k].layer})`);
}

function formatValue(key: ProjectSettingKey, value: unknown): string {
  if (key === "floors") {
    const floors = value as Floor[];
    return floors.length === 0 ? "none" : floors.map((f) => `${f.prefix}≥${f.tier}`).join(", ");
  }
  if (key === "budgets") {
    const entries = Object.entries(value as Budgets);
    return entries.length === 0 ? "no limits" : entries.map(([t, n]) => `tier ${t}: ${n}`).join(", ");
  }
  return String(value);
}

// Load-time parsing and checks. Each throws an Error naming the config path.

const isTier = (n: unknown): n is Tier => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 5;

/** `at` is the key's config path ("max_attempts", "defaults.floors", `projects["o/n"].budgets`). */
export function parseSetting<K extends ProjectSettingKey>(key: K, value: unknown, at: string): ProjectSettings[K] {
  switch (key) {
    case "max_attempts":
    case "max_diff_lines":
    case "max_diff_files":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${at} must be a positive integer`);
      return value as ProjectSettings[K];
    case "budgets": {
      if (!isRecord(value)) throw new Error(`${at} must be an object of tier (1–5) to tokens`);
      const out: Budgets = {};
      for (const [t, n] of Object.entries(value)) {
        if (!/^[1-5]$/.test(t)) throw new Error(`${at} key "${t}" must be a tier from 1 to 5`);
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error(`${at}.${t} must be a positive integer`);
        out[Number(t) as Tier] = n;
      }
      return out as ProjectSettings[K];
    }
    case "floors": {
      if (!Array.isArray(value)) throw new Error(`${at} must be an array of { prefix, tier }`);
      return value.map((f: unknown, i) => {
        if (!isRecord(f) || typeof f.prefix !== "string") throw new Error(`${at}[${i}].prefix must be a string`);
        if (!isTier(f.tier)) throw new Error("tiers must be integers 1–5");
        return { prefix: f.prefix, tier: f.tier };
      }) as ProjectSettings[K];
    }
  }
  throw new Error(`${at}: not a per-project setting`);
}

/** Config path of a key inside a project block. */
export function projectPath(project: string, key: string): string {
  return `projects[${JSON.stringify(project)}].${key}`;
}

/**
 * The checked layers from a parsed factory.config.json (unknown keys already rejected). Fails when a key is
 * set both at top level and in `defaults`, when a project ID is not `configuredProject`, on a bad value, and
 * when a project value loosens a gate past the global value.
 */
export function settingsLayers(raw: Record<string, unknown>, configuredProject: string): SettingsLayers {
  const defaults: Partial<ProjectSettings> = {};
  const rawDefaults = raw.defaults;
  if (rawDefaults !== undefined && !isRecord(rawDefaults)) throw new Error("defaults must be an object of per-project setting keys");
  for (const k of PROJECT_SETTING_KEYS) {
    const top = raw[k];
    const def = rawDefaults?.[k];
    if (top !== undefined && def !== undefined) {
      throw new Error(`"${k}" is set both at top level and in defaults; keep one`);
    }
    if (top !== undefined) set(defaults, k, parseSetting(k, top, k));
    else if (def !== undefined) set(defaults, k, parseSetting(k, def, `defaults.${k}`));
  }

  const global = globalSettings({ defaults, projects: {} });
  const projects: Record<string, Partial<ProjectSettings>> = {};
  const rawProjects = raw.projects;
  if (rawProjects !== undefined && !isRecord(rawProjects)) throw new Error("projects must be an object keyed by project ID (owner/name)");
  for (const [id, block] of Object.entries(rawProjects ?? {})) {
    if (id !== configuredProject) {
      throw new Error(`project ${JSON.stringify(id)} in projects does not match the configured repo's ID ${JSON.stringify(configuredProject)} (repo.owner/repo.name)`);
    }
    if (!isRecord(block)) throw new Error(`projects[${JSON.stringify(id)}] must be an object`);
    const own: Partial<ProjectSettings> = {};
    for (const k of PROJECT_SETTING_KEYS) {
      if (block[k] === undefined) continue;
      const at = projectPath(id, k);
      const v = parseSetting(k, block[k], at);
      const why = loosening(k, v, global[k].value);
      if (why !== null) throw new Error(`${at} ${why}; a project may only tighten a gate`);
      set(own, k, v);
    }
    projects[id] = own;
  }
  return { defaults, projects };
}

function set<K extends ProjectSettingKey>(o: Partial<ProjectSettings>, k: K, v: ProjectSettings[K]): void { o[k] = v; }

// Runtime overrides (design 2026-11-03, "Settings change at runtime"). `factory settings set` stores an override
// in the store; every process reads the overrides through resolveSettings, the one function that gives a
// settable key's effective value: override if set, else the config file value, else the built-in default.
// A global override sits above the file's top-level value, a project override above the file's project block,
// and the learned layer stays on top (settingsFor).

/**
 * Every run kind a worker can claim, in the order `worker_kinds` lists them by default (design 05-interactive-sessions).
 * The one list: the worker's claim, its startup check and the `worker_kinds` check read it here, since core cannot
 * import the worker. `interactive` and `manual` are never claimed.
 */
export const WORKER_KINDS = ["triage", "review", "merge-check", "update", "restart", "improve", "implement", "resolve", "screenshot", "judge", "routine"] as const satisfies readonly RunKind[];

/**
 * `worker_kinds`: a non-empty list of distinct kinds from WORKER_KINDS, or the message that names the setting. An
 * empty list is refused: a worker that claims nothing is `workers pause`, which says so.
 */
export function workerKinds(value: unknown): RunKind[] {
  const known = (WORKER_KINDS as readonly unknown[]);
  if (!Array.isArray(value)) throw new Error(`worker_kinds must be a list of run kinds from ${WORKER_KINDS.join(", ")}`);
  if (value.length === 0) throw new Error("worker_kinds must list at least one run kind; to stop every claim, use `factory workers pause`");
  const seen = new Set<unknown>();
  for (const k of value) {
    if (!known.includes(k)) throw new Error(`worker_kinds: unknown run kind ${JSON.stringify(k)}; the kinds are ${WORKER_KINDS.join(", ")}`);
    if (seen.has(k)) throw new Error(`worker_kinds: run kind "${String(k)}" is listed twice`);
    seen.add(k);
  }
  return [...value] as RunKind[];
}

export type GateSettableKey = (typeof GATE_SETTABLE_KEYS)[number];
export type GlobalSettableKey = Exclude<SettableKey, ProjectSettableKey>;

/** Keys whose change needs `approve_merge` on the project (design 08-settings): they decide what merges without a person. */
export const APPROVE_MERGE_KEYS: readonly SettableKey[] = ["mode", "auto_merge_max_tier"];
/** Keys only the owner changes (design 08-settings): plugins the factory runs, what it asks before a write (`permission_mode`, whose loosening also needs approve_merge), the context folders the chat reads (`contexts`, `contexts_enabled`), the hosts whose page steps are stored (`activity.steps_hosts`, `activity.steps_scope`), and the dashboard's look (`appearance`). */
export const OWNER_KEYS: readonly SettableKey[] = ["integrations", "calendar", "permission_mode", "permission_window", "contexts", "contexts_enabled", "activity.steps_hosts", "activity.steps_scope", "appearance"];

/** Keys that change only by a reviewed PR to factory.config.json (guards and secrets included). */
export const PR_ONLY_KEYS = [
  "plugins", "repo", "store", "floors", "dials", "secrets", "egress", "broker", "deny_paths", "env", "toolchain",
  "outbound.batching", "merge_queue.depth", "hooks", "packs.auto_approve_read_only", "activity.retention_days",
] as const;

// What each key controls and when a change applies live in its `*.setting.ts` file (RFC 0015 M10), read through
// the settings catalog (src/runtime); tests/settings-catalog.test.ts holds the key lists here and the catalog equal.

// @companion-of settable-key: add the key to SETTABLE_DEFAULTS and the resolver; keep the key lists equal to the settings catalog.
/** The built-in default of each settable key, in the form factory.config.json writes it (a key with a setting file read there reads it from that file). */
export const SETTABLE_DEFAULTS: Readonly<Record<SettableKey, unknown>> = Object.freeze({
  max_attempts: BUILT_IN_SETTINGS.max_attempts,
  max_loops: 3,
  max_restart: maxRestart.default, retry_base_ms: retryBase.default, retry_max_ms: retryMax.default,
  max_diff_lines: BUILT_IN_SETTINGS.max_diff_lines,
  max_diff_files: BUILT_IN_SETTINGS.max_diff_files,
  run_timeout_ms: runTimeout.default, lease_ms: lease.default,
  first_output_ms: STALL_DEFAULTS.first_output_ms,
  stall_minutes: STALL_DEFAULTS.stall_minutes,
  models: { cheap: "haiku", standard: "sonnet", strong: "opus" },
  model_by: DEFAULT_MODEL_BY,
  poll_interval_ms: 30_000,
  tick_ms: 2_000,
  heartbeat_ms: 60_000,
  workers: 1, project_workers: null, test_slots: null,
  phases_auto_approve: false,
  hold_policy: DEFAULT_COORDINATION.hold_policy, auto_grant_test_paths: true, test_globs: ["tests/**", "**/*.test.*"],
  ...ALARM_DEFAULTS,
  host_swap_limit_pct: hostSwapPct.default!, host_swap_samples: hostSwapSamples.default!, host_process_limit_gb: hostProcessGb.default!, host_process_growth_gb_per_day: hostGrowthGb.default!, host_samples_retention_days: hostRetention.default!,
  session_idle_hours: sessionIdle.default!,
  "standing_approvals.threshold": 10, "spend.daily_budget_usd": null, "spend.weekly_budget_usd": null, "spend.coordinator_daily_usd": coordinatorDaily.default!,
  mode: "manual",
  auto_merge_max_tier: 0, permission_mode: permissionMode.default!, permission_window: null,
  message_style: "",
  notice_kinds: [...NOTICE_KINDS], quiet_hours: "", review_time: "09:00", summary_morning_time: summaryMorning.default, summary_evening_time: summaryEvening.default, suggestions_max_per_run: suggestMax.default!, suggestions_window_days: suggestDays.default!, notify_channels: [], integrations: {}, calendar: [], contexts: null, contexts_enabled: {}, "activity.steps_hosts": stepsHosts.default!, "activity.steps_scope": stepsScope.default!, appearance: appearance.default!,
  stall_ms: STALL_DEFAULTS.stall_ms, probe_interval_ms: STALL_DEFAULTS.probe_interval_ms, conflict_hotspot_threshold: DEFAULT_HOTSPOT_THRESHOLD,
  auth_pause_ms: 1_800_000, // shown as the default; with no override and no file value it follows the effective retry_max_ms
  max_coordination_cost: DEFAULT_COORDINATION.max_cost, hotspot_weight: DEFAULT_COORDINATION.hotspot_weight, mechanical_weight: DEFAULT_COORDINATION.mechanical_weight, tool_grants: {},
  intake_label: null, // no built-in default: the config file must say, and its value applies
  worker_kinds: [...WORKER_KINDS], agent_stop_check_ms: AGENT_STOP_CHECK_MS_DEFAULT, coordinator: false,
});

export const HEARTBEAT_LEASE_MESSAGE = "heartbeat_ms must be well under lease_ms";
export const RETRY_ORDER_MESSAGE = "retry_base_ms must not exceed retry_max_ms";

export const isSettableKey = (key: string): key is SettableKey => (SETTABLE_KEYS as readonly string[]).includes(key);
export const isProjectSettableKey = (key: string): key is ProjectSettableKey => (PROJECT_SETTABLE_KEYS as readonly string[]).includes(key);
export const isGateSettableKey = (key: string): key is GateSettableKey => (GATE_SETTABLE_KEYS as readonly string[]).includes(key);
export const isPrOnlyKey = (key: string): boolean => (PR_ONLY_KEYS as readonly string[]).includes(key);

/** Why `settings set` / `reset` refuses `key`, or null when it is settable. */
export function keyRefusal(key: string): string | null {
  if (isSettableKey(key)) return null;
  if (isPrOnlyKey(key)) return `"${key}" changes by PR only: edit factory.config.json in a reviewed change`;
  return `"${key}" is not settable; the settable keys are ${SETTABLE_KEYS.join(", ")}`;
}

/** `workers` from factory.config.json: absent means 1, otherwise an integer of 0 or more (0: none claims) or startup fails. */
export function workerCount(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`workers must be an integer of 0 or more (got ${JSON.stringify(value) ?? String(value)})`);
  }
  return value;
}

/**
 * `max_workers` from factory.config.json: the worker slots a process has, which sizes the supervisor's worker
 * index block. Absent means `workers`; otherwise an integer of at least `workers` or startup fails. The live
 * `workers` setting may go anywhere from 0 to this without a restart.
 */
export function maxWorkers(workers: number, value: unknown): number {
  if (value === undefined) return workers;
  if (typeof value !== "number" || !Number.isInteger(value) || value < workers) {
    throw new Error(`max_workers must be an integer of at least workers (${workers}) (got ${JSON.stringify(value) ?? String(value)})`);
  }
  return value;
}

/** A boolean, or the config loader's message for `key`. */
export function booleanSetting(key: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(`${key} must be true or false`);
  return value;
}

/** A positive integer, or the config loader's message for `key`. */
export function positiveInteger(key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

/** `intake_label`: a non-empty string, or the config loader's message. */
export function intakeLabel(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`intake_label must be a non-empty string (got ${JSON.stringify(value) ?? String(value)})`);
  return value;
}

/** Checks one settable value; throws the message the config loader gives for that key. */
export function parseSettable<K extends SettableKey>(key: K, value: unknown): SettableValues[K] {
  switch (key) {
    case "max_attempts":
    case "max_diff_lines":
    case "max_diff_files":
      return parseSetting(key as GateSettableKey, value, key) as SettableValues[K];
    case "models": return parseModels(value) as SettableValues[K];
    case "model_by":
      if (value === undefined) throw new Error("model_by must be an object");
      return parseModelBy(value) as SettableValues[K];
    case "workers":
      if (value === undefined) throw new Error("workers must be an integer of 0 or more (got undefined)");
      return workerCount(value) as SettableValues[K];
    case "phases_auto_approve": case "auto_grant_test_paths": case "coordinator": return booleanSetting(key, value) as SettableValues[K];
    case "hold_policy": return parseHoldPolicy(value) as SettableValues[K];
    case "mode": case "permission_mode": {
      const allowed: readonly unknown[] = key === "mode" ? MODES : PERMISSION_MODES;
      if (!allowed.includes(value)) throw new Error(`${key} must be ${allowed.map((m) => `"${m}"`).join(" or ")}`);
      return value as SettableValues[K];
    }
    case "auto_merge_max_tier":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > AUTO_MERGE_TIER_MAX) {
        throw new Error(`auto_merge_max_tier must be a whole number from 0 to ${AUTO_MERGE_TIER_MAX}; tier 4 and the gate list never merge automatically`);
      }
      return value as SettableValues[K];
    case "message_style": return parseMessageStyle(value) as SettableValues[K];
    case "notice_kinds": return parseNoticeKinds(value) as SettableValues[K];
    case "quiet_hours": return quietHoursSetting(value) as SettableValues[K]; case "review_time": case "summary_morning_time": case "summary_evening_time": if ((value === "" && key === "review_time") || (typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value))) return value as SettableValues[K]; throw new Error(`${key} must be "HH:MM" (24-hour, local time, 00:00 to 23:59)${key === "review_time" ? ', or "" to turn holding off' : ""}`); // design 09-status-page, 08-schedules-actions
    case "notify_channels": return parseNotifyChannels(value) as SettableValues[K];
    case "integrations": return integrationEntries(value) as SettableValues[K]; case "contexts_enabled": return parseContextsEnabled(value) as SettableValues[K]; case "contexts": return parseContextsSetting(value) as SettableValues[K]; case "activity.steps_hosts": return parseStepsHosts(value) as SettableValues[K]; case "activity.steps_scope": return parseStepsScope(value) as SettableValues[K]; case "appearance": return parseAppearance(value) as SettableValues[K]; case "permission_window": return parsePermissionWindow(value) as SettableValues[K]; case "tool_grants": return toolGrantsShape(value) as SettableValues[K];
    case "calendar": case "test_globs": try { return parseNotifyChannels(value) as SettableValues[K]; } catch { throw new Error(`${key} must be a list of distinct ${key === "calendar" ? "calendar plugin names" : "globs"}, or [] for none`); } // the same list check
    case "max_coordination_cost": case "hotspot_weight": case "mechanical_weight": {
      const problem = coordinationProblems({ [key]: value ?? null })[0];
      if (problem) throw new Error(problem);
      return value as SettableValues[K];
    }
    case "intake_label": return (value === null ? null : intakeLabel(value)) as SettableValues[K]; // null: none, the file's applies
    case "spend.daily_budget_usd": case "spend.weekly_budget_usd": return usdBudget(key, value) as SettableValues[K]; case "spend.coordinator_daily_usd": if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`${key} must be a positive dollar amount, such as 5; it has no "none"`); return value as SettableValues[K]; // a limit, never null (design 06-spend)
    case "worker_kinds": return workerKinds(value) as SettableValues[K]; case "test_slots": case "project_workers": return (value === null ? null : positiveInteger(key, value)) as SettableValues[K]; // null: none, the cap follows the cores
    default:
      return positiveInteger(key, value) as SettableValues[K];
  }
}

/** `integrations` as stored: interface → plugin name. Which are valid is the registry's to say (plugins.ts checkIntegrations, on set). */
function integrationEntries(v: unknown): Record<string, string> {
  if (v === null || typeof v !== "object" || Array.isArray(v) || Object.values(v).some((n) => typeof n !== "string" || n.trim() === "")) throw new Error("integrations must be an object from interface to plugin name");
  return { ...(v as Record<string, string>) };
}

/** A ModelTable back in the form `model_by` is written in, so it can be checked and stored like any value. */
export function modelByRaw(table: ModelTable): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kind of MODEL_RUN_KINDS) out[kind] = Object.fromEntries(TIER_KEYS.map((t) => [t, table.by[kind][Number(t) as Tier]]));
  out.retry_up = table.retry_up;
  return out;
}

/** What the config file says, before any override. Checked at load. */
export interface SettingsBase {
  /** The global keys the file sets, as written there. A key that is absent takes its built-in default. */
  file: Partial<Record<GlobalSettableKey, unknown>>;
  /** The file's per-project layers: `defaults` holds the file's global value of each per-project key. */
  layers: SettingsLayers;
  /** The file's `max_workers` (absent: the file's `workers`): no `workers` override goes above it. */
  max_workers?: number;
}

type OverrideRow = Pick<SettingOverride, "key" | "project" | "value">;

const CROSS_CHECKS: readonly { keys: readonly [SettableKey, SettableKey]; bad: (v: SettableValues) => boolean; message: string }[] = [
  { keys: ["heartbeat_ms", "lease_ms"], bad: (v) => v.heartbeat_ms * 2 >= v.lease_ms, message: HEARTBEAT_LEASE_MESSAGE },
  { keys: ["retry_base_ms", "retry_max_ms"], bad: (v) => v.retry_base_ms > v.retry_max_ms, message: RETRY_ORDER_MESSAGE },
];

/**
 * The effective value of every settable key: override if set, else the config file value, else the built-in
 * default. The one function the controller, the worker pool and `factory settings` read settings through.
 * A stored override that fails a check (bad JSON or value, heartbeat × 2 ≥ lease, base above max, a project
 * value that would loosen its gate past the global value) is left out and reported in `ignored`; its key keeps
 * the file value. `label` names a project in a reason (default: the project string itself).
 */
export function resolveSettings(base: SettingsBase, overrides: readonly OverrideRow[], label: (project: string) => string = (p) => p): ResolvedSettings {
  const ignored: IgnoredOverride[] = [];
  const ignore = (o: OverrideRow, reason: string) => ignored.push({ key: o.key, project: o.project, value: o.value, reason });
  const globalOv = new Map<SettableKey, { o: OverrideRow; value: unknown; raw: unknown }>();
  const projectOv: { o: OverrideRow; key: ProjectSettableKey; value: number | Mode | boolean }[] = [];
  for (const o of overrides) {
    const refused = keyRefusal(o.key);
    if (refused) {
      ignore(o, refused);
      continue;
    }
    const key = o.key as SettableKey;
    if (o.project !== "" && !isProjectSettableKey(key)) {
      ignore(o, `${key} has no per-project value; only ${PROJECT_SETTABLE_KEYS.join(", ")} do`);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(o.value);
    } catch {
      ignore(o, `${key}: the stored value is not JSON`);
      continue;
    }
    let value: unknown;
    try {
      value = parseSettable(key, raw);
    } catch (err) {
      ignore(o, err instanceof Error ? err.message : String(err));
      continue;
    }
    if (o.project === "") globalOv.set(key, { o, value, raw });
    else projectOv.push({ o, key: key as ProjectSettableKey, value: value as number | Mode | boolean });
  }

  const fromFile = (k: SettableKey): ResolvedSetting => {
    const f = isGateSettableKey(k) ? base.layers.defaults[k] : isProjectSettableKey(k) || k === "contexts" ? undefined : base.file[k]; // the file's contexts: Loaded.contexts, checked at load (08-contexts)
    return f === undefined
      ? { value: parseSettable(k, SETTABLE_DEFAULTS[k]), raw: SETTABLE_DEFAULTS[k], source: "default" }
      : { value: parseSettable(k, f), raw: f, source: "file" };
  };
  const build = () => {
    const g = {} as Record<SettableKey, ResolvedSetting>;
    for (const k of SETTABLE_KEYS) {
      const ov = globalOv.get(k);
      g[k] = ov ? { value: ov.value as SettableValues[typeof k], raw: ov.raw, source: "override" } : fromFile(k);
    }
    if (g.auth_pause_ms.source === "default") g.auth_pause_ms = { ...g.retry_max_ms, source: "default" }; // follows retry_max_ms (05-restarts)
    return g as ResolvedSettings["global"];
  };
  const valuesOf = (g: ResolvedSettings["global"]) =>
    Object.fromEntries(SETTABLE_KEYS.map((k) => [k, g[k].value])) as unknown as SettableValues;
  const drop = (k: SettableKey, reason: string) => {
    const ov = globalOv.get(k);
    if (!ov) return;
    ignore(ov.o, reason);
    globalOv.delete(k);
  };

  let global = build();
  for (const c of CROSS_CHECKS) {
    if (!c.bad(valuesOf(global))) continue;
    for (const k of c.keys) drop(k, c.message);
    global = build();
  }
  // A global override may not leave a project's file value looser than itself (it would be refused at load).
  for (const k of GATE_SETTABLE_KEYS) {
    const ov = globalOv.get(k);
    if (!ov) continue;
    for (const [p, block] of Object.entries(base.layers.projects)) {
      const own = block[k];
      if (own !== undefined && loosening(k, own, ov.value as number) !== null) {
        drop(k, `${k} ${String(ov.value)} would leave ${projectPath(label(p), k)} (${own}) looser than the global value; a project may only tighten a gate`);
        break;
      }
    }
  }
  global = build();

  const defaults: Partial<ProjectSettings> = { ...base.layers.defaults };
  for (const k of GATE_SETTABLE_KEYS) if (globalOv.has(k)) defaults[k] = global[k].value;
  const projects: Record<string, Partial<ProjectSettings>> = {};
  const sources: ResolvedSettings["projects"] = {};
  for (const [p, block] of Object.entries(base.layers.projects)) {
    projects[p] = { ...block };
    for (const k of GATE_SETTABLE_KEYS) {
      const v = block[k];
      if (v !== undefined) (sources[p] ??= {})[k] = { value: v, source: "file" };
    }
  }
  for (const po of projectOv) {
    if (isGateSettableKey(po.key)) { // `mode` is no gate (design 08-settings): a project's mode stands on its own, outside the per-project layers.
      const why = loosening(po.key, po.value as number, global[po.key].value);
      if (why !== null) {
        ignore(po.o, `${projectPath(label(po.o.project), po.key)} ${why}; a project may only tighten a gate`);
        continue;
      }
      projects[po.o.project] = { ...projects[po.o.project], [po.key]: po.value };
    } else if (po.key === "auto_grant_test_paths" && po.value === true && !global.auto_grant_test_paths.value) { ignore(po.o, `${projectPath(label(po.o.project), po.key)} true is looser than the global false; a project may only turn it off`); continue; }
    (sources[po.o.project] ??= {})[po.key] = { value: po.value, source: "override" };
  }

  const workers_cap = workersCap(base);
  const values = { ...valuesOf(global), workers: Math.min(global.workers.value, workers_cap) };
  return { global, values, layers: { defaults, projects }, projects: sources, ignored, workers_cap };
}

/** One key's effective value: for `project`, its own value where it has one, else the global value. */
export function effectiveSetting<K extends SettableKey>(r: ResolvedSettings, key: K, project = ""): ResolvedSetting<K> {
  if (project !== "" && isProjectSettableKey(key)) {
    const own = r.projects[project]?.[key];
    if (own) return { value: own.value as SettableValues[K], raw: own.value, source: own.source };
  }
  if (key === "workers") return { ...r.global.workers, value: r.values.workers } as ResolvedSetting<K>;
  return r.global[key];
}

/** The most worker slots a process has: the file's `max_workers`, else its `workers`, else 1. */
export function workersCap(base: SettingsBase): number {
  return base.max_workers ?? parseSettable("workers", base.file.workers ?? SETTABLE_DEFAULTS.workers);
}

/** The base a FactoryConfig alone gives: every key from the config, as if the file set it. For tests and lone loops. */
export function baseFromConfig(config: FactoryConfig, models?: { table: ModelTable; names?: ModelNames | undefined }): SettingsBase {
  const file: Partial<Record<GlobalSettableKey, unknown>> = { intake_label: config.intake_label, ...(config.tool_grants ? { tool_grants: config.tool_grants } : {}) };
  for (const k of CONFIG_KEYS) if (config[k] !== undefined) file[k] = config[k];
  const c = config.coordination;
  if (c) Object.assign(file, { hold_policy: c.hold_policy, max_coordination_cost: c.max_cost, hotspot_weight: c.hotspot_weight, mechanical_weight: c.mechanical_weight });
  if (models) file.model_by = modelByRaw(models.table);
  if (models?.names) file.models = models.names;
  return { file, layers: config.settings, ...(config.max_workers !== undefined ? { max_workers: config.max_workers } : {}) };
}

/** The settable keys a FactoryConfig holds under their own name: baseFromConfig reads them, the live view writes them. */
const CONFIG_KEYS = [
  "max_loops", "max_restart", "retry_base_ms", "retry_max_ms", "run_timeout_ms", "first_output_ms", "stall_minutes", "poll_interval_ms", "tick_ms", "heartbeat_ms",
  "lease_ms", "workers", "phases_auto_approve", "alarm_repeat_count", "alarm_window_minutes", "alarm_restart_count", "stall_ms", "probe_interval_ms", "auth_pause_ms",
] as const satisfies readonly (GlobalSettableKey & keyof FactoryConfig)[];

/** Reads the stored overrides; the store's FactoryStore.listSettingOverrides. */
export interface OverrideSource {
  listSettingOverrides(): Promise<SettingOverride[]>;
}

/**
 * The settings a running process acts on. refresh() re-reads the stored overrides and learned values (the controller each tick, the worker pool each tick, a worker before
 * each claim and each lease renewal) and hands `integrations` to the plugin holders (src/runtime/live-tacit.ts) and `calendar` to the calendar holder; the getters return
 * the last resolved values without I/O. Only a cache of store rows: no replica needs it, and a restart rebuilds it. A failed read keeps the values in use; an override that fails a check is logged once and ignored.
 */
export class LiveSettings {
  private current: ResolvedSettings;
  private view: FactoryConfig;
  private readonly reported = new Set<string>();

  constructor(
    private readonly opts: {
      config: FactoryConfig; base: SettingsBase; source?: OverrideSource | null; learned?: { refresh(): Promise<void> }; log?: Logger; integrations?: readonly { apply(e: Readonly<Record<string, string>>): Promise<void> }[]; calendar?: { apply(names: readonly string[]): Promise<void> };
    },
  ) {
    this.current = resolveSettings(opts.base, [], this.label);
    this.view = this.viewOf(this.current);
  }

  /** No stored overrides: the config's values, fixed. What a Worker or Controller built without settings uses. */
  static fixed(config: FactoryConfig, models?: { table: ModelTable; names?: ModelNames | undefined }): LiveSettings {
    return new LiveSettings({ config, base: baseFromConfig(config, models) });
  }

  async refresh(): Promise<void> {
    await this.opts.learned?.refresh(); // the learned layer's cache (StoredLearnedSettings), which keeps its values on a failed read
    const source = this.opts.source;
    if (!source) return;
    let rows: SettingOverride[];
    try {
      rows = await source.listSettingOverrides();
    } catch (err) {
      this.opts.log?.warn("settings overrides could not be read; keeping the values in use", {
        error: errorText(err),
      });
      return;
    }
    this.current = resolveSettings(this.opts.base, rows, this.label);
    this.view = this.viewOf(this.current);
    await Promise.all([...(this.opts.integrations ?? []).map((h) => h.apply(this.current.values.integrations)), this.opts.calendar?.apply(this.current.values.calendar)]);
    for (const i of this.current.ignored) {
      const sig = JSON.stringify([i.key, i.project, i.value]);
      if (this.reported.has(sig)) continue;
      this.reported.add(sig);
      this.opts.log?.warn("settings override ignored; the file value stays in use", { key: i.key, project: i.project || null, reason: i.reason });
    }
  }

  /** The config with every settable key at its effective value. */
  config(): FactoryConfig {
    return this.view;
  }

  values(): SettableValues {
    return this.current.values;
  }

  resolved(): ResolvedSettings {
    return this.current;
  }

  /** `system` with the owner's `message_style` after it, as it stands now (design 04-agents); empty: `system` unchanged. */
  styled(system: string): string {
    return withMessageStyle(system, this.current.values.message_style);
  }

  /** Whether `paths` are test paths only (testPathsOnly); autoGrantable: also a few ordinary files (design 05-restart-asks). */ testPathsOnly(paths: readonly string[]): boolean { return testPathsOnly(paths, this.current.values.test_globs); }
  autoGrantable(project: string, paths: readonly string[]): boolean { return effectiveSetting(this.current, "auto_grant_test_paths", project).value && (this.testPathsOnly(paths) || fewOrdinaryPaths(paths)); }
  /** Whether `paths` are gate files the gate grant may take (gatePathsOnly, design 03-risk). */ gateGrantable(paths: readonly string[]): boolean { return gatePathsOnly(paths); }
  /** Worker slots that may claim: the effective `workers`, capped at the file's `max_workers`. */
  workers(): number {
    return this.current.values.workers;
  }

  /** The project's cap on runs holding a worker (`project_workers`), held to `workers`; null: none set. */
  projectWorkers(project: string): number | null {
    const v = effectiveSetting(this.current, "project_workers", project).value;
    return v === null ? null : Math.min(v, this.workers());
  }

  /** The model table and, unless no config names them, the model name per class. */
  models(): { table: ModelTable; names?: ModelNames } {
    const r = this.current;
    return r.global.models.source === "default" ? { table: r.values.model_by } : { table: r.values.model_by, names: r.values.models };
  }

  private readonly label = (project: string): string => (project === this.opts.config.project.key ? this.opts.config.project.label : project);

  private viewOf(r: ResolvedSettings): FactoryConfig {
    const v = r.values;
    const c = this.opts.config.coordination;
    // The settable coordination keys live in the claim's coordination settings; a config with none and no override keeps none.
    const live = c || (["hold_policy", "max_coordination_cost", "hotspot_weight", "mechanical_weight"] as const).some((k) => r.global[k].source !== "default");
    const coordination = { ...(c ?? DEFAULT_COORDINATION), hold_policy: v.hold_policy, max_cost: v.max_coordination_cost, hotspot_weight: v.hotspot_weight, mechanical_weight: v.mechanical_weight };
    return {
      ...this.opts.config,
      ...(live ? { coordination } : {}),
      intake_label: v.intake_label ?? this.opts.config.intake_label, // null: no file value and no override, the config's own stays
      settings: r.layers, ...(r.global.tool_grants.source === "default" ? {} : { tool_grants: v.tool_grants }), // grants in force: an override, else the file's
      ...(Object.fromEntries(CONFIG_KEYS.map((k) => [k, v[k]])) as Pick<SettableValues, (typeof CONFIG_KEYS)[number]>),
    };
  }
}
