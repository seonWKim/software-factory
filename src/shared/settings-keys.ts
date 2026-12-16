// The settable keys, modes and resolved setting shapes (design 06-settings). Pure; src/core/settings.ts resolves them.

import type { ModelNames, ModelTable } from "./model-choice.js";
import type { HoldPolicy } from "./stores/coordination.js";
import type { PermissionMode } from "./stores/permission-mode.js";
import type { NoticeKind } from "./stores/notifications.js";
import type { ContextSetting, StepsScope } from "./setting-types.js";
import type { ToolGrants } from "./config-types.js";
import type { RunKind } from "./types.js";
import type { SettingsLayers } from "./settings-values.js";

// @companion-of settable-key: add the new key to SETTABLE_KEYS (and to a project or gate list when it applies there).
/** The keys `factory settings set` accepts. An allow-list: every other key is refused. */
export const SETTABLE_KEYS = [
  "max_attempts",
  "max_loops", "max_restart",
  "retry_base_ms", "retry_max_ms",
  "max_diff_lines", "max_diff_files",
  "run_timeout_ms", "first_output_ms", "stall_minutes",
  "models", "model_by",
  "poll_interval_ms", "tick_ms",
  "heartbeat_ms", "lease_ms",
  "workers", "project_workers", "test_slots",
  "phases_auto_approve", "hold_policy", "auto_grant_test_paths", "test_globs",
  "alarm_repeat_count", "alarm_window_minutes", "alarm_restart_count",
  "host_swap_limit_pct", "host_swap_samples", "host_process_limit_gb", "host_process_growth_gb_per_day", "host_samples_retention_days",
  "session_idle_hours",
  "standing_approvals.threshold",
  "mode", "auto_merge_max_tier", "permission_mode", "permission_window",
  "message_style", "notice_kinds", "quiet_hours", "review_time", "summary_morning_time", "summary_evening_time", "suggestions_max_per_run", "suggestions_window_days", "notify_channels", "integrations", "calendar", "contexts", "contexts_enabled", "activity.steps_hosts", "activity.steps_scope", "appearance",
  "stall_ms", "probe_interval_ms", "auth_pause_ms", "max_coordination_cost", "hotspot_weight", "mechanical_weight", "intake_label", "spend.daily_budget_usd", "spend.weekly_budget_usd", "spend.coordinator_daily_usd", "tool_grants", "conflict_hotspot_threshold",
  "worker_kinds", "agent_stop_check_ms", "coordinator",
] as const;

export type SettableKey = (typeof SETTABLE_KEYS)[number];

/** Settable keys that are per-project gates: a project value may only tighten the global one. */
export const GATE_SETTABLE_KEYS = ["max_attempts", "max_diff_lines", "max_diff_files"] as const;

/** Settable keys that take `--project`: the gates a project may tighten, `mode` (design 08-settings), and `auto_grant_test_paths`, which a project may only turn off (05-restarts). */
export const PROJECT_SETTABLE_KEYS = [...GATE_SETTABLE_KEYS, "mode", "auto_grant_test_paths", "project_workers"] as const;

 export type ProjectSettableKey = (typeof PROJECT_SETTABLE_KEYS)[number];

/** The factory's two modes (design 03-risk): `manual` waits for a person at both gates; `auto` may pass them itself. */
export const MODES = ["manual", "auto"] as const;

 export type Mode = (typeof MODES)[number];

/** The dashboard's light or dark choice (design 08-settings, `appearance`): System follows the system colour scheme. Not the factory's `mode`. */
export const APPEARANCE_MODES = ["system", "light", "dark"] as const;
/** The dashboard's named palettes (design-system/tokens.json `themes`, plus the default gongbang, which has no override). */
export const THEMES = ["gongbang", "nord", "rose-pine", "gruvbox", "high-contrast", "color-blind-safe"] as const;
/** The owner's stored appearance: light or dark, the palette, and see-through panels (stored only for now). */
export interface Appearance { mode: (typeof APPEARANCE_MODES)[number]; theme: (typeof THEMES)[number]; see_through: boolean }

/** A timed permission window (design 08-permissions, `permission_window`): its ID (keys its one report), the mode in force inside it, and its end (ISO UTC). */
export interface PermissionWindow { id: string; mode: PermissionMode; ends_at: string }

/** The highest `auto_merge_max_tier` the setting takes: tier 4 and up never merge automatically. */
export const AUTO_MERGE_TIER_MAX = 3;

export interface SettableValues {
  max_attempts: number;
  max_loops: number; max_restart: number;
  retry_base_ms: number; retry_max_ms: number;
  max_diff_lines: number;
  max_diff_files: number;
  run_timeout_ms: number;
  first_output_ms: number;
  stall_minutes: number;
  models: ModelNames;
  model_by: ModelTable;
  poll_interval_ms: number;
  tick_ms: number;
  heartbeat_ms: number;
  lease_ms: number;
  workers: number; project_workers: number | null; test_slots: number | null; // null: none set, the cap follows the host's cores (testSlotCap)
  phases_auto_approve: boolean;
  hold_policy: HoldPolicy; auto_grant_test_paths: boolean; test_globs: string[];
  alarm_repeat_count: number;
  alarm_window_minutes: number;
  alarm_restart_count: number;
  host_swap_limit_pct: number; host_swap_samples: number; host_process_limit_gb: number; host_process_growth_gb_per_day: number; host_samples_retention_days: number; // the host memory alarms (design 05-alarms)
  session_idle_hours: number; // the idle-session alarm (design 05-alarms)
  "standing_approvals.threshold": number; "spend.daily_budget_usd": number | null; "spend.weekly_budget_usd": number | null; "spend.coordinator_daily_usd": number; // dollars; null: no budget (the coordinator's daily limit is never null, design 06-spend)
  mode: Mode; permission_mode: PermissionMode; permission_window: PermissionWindow | null;
  auto_merge_max_tier: number;
  message_style: string;
  notice_kinds: NoticeKind[]; quiet_hours: string; review_time: string; summary_morning_time: string; summary_evening_time: string; suggestions_max_per_run: number; suggestions_window_days: number; notify_channels: string[];
  integrations: Readonly<Record<string, string>>; calendar: readonly string[]; contexts: readonly ContextSetting[] | null; contexts_enabled: Readonly<Record<string, boolean>>; "activity.steps_hosts": readonly string[]; "activity.steps_scope": StepsScope; appearance: Appearance; // interface → plugin name (no entry: the config's choice); calendar plugin names
  stall_ms: number; probe_interval_ms: number; auth_pause_ms: number; conflict_hotspot_threshold: number;
  max_coordination_cost: number; hotspot_weight: number; mechanical_weight: number; tool_grants: ToolGrants; // run kind → granted tools (design 08-settings)
  intake_label: string | null; // null: no built-in default, and neither the file nor an override says
  worker_kinds: RunKind[]; agent_stop_check_ms: number; coordinator: boolean; // the run kinds a worker claims (design 05-interactive-sessions); the gate Stop check's limit (04-pre-push-gates); the coordinator's switch (05-coordinator)
}

export type SettingSource = "override" | "file" | "default";

export interface ResolvedSetting<K extends SettableKey = SettableKey> {
  value: SettableValues[K];
  /** The value as written (file, override or default), for display. */
  raw: unknown;
  source: SettingSource;
}

export interface IgnoredOverride {
  key: string;
  project: string;
  value: string;
  reason: string;
}

export interface ResolvedSettings {
  /** Each key's global effective value and its source. `workers` is not capped here. */
  global: { [K in SettableKey]: ResolvedSetting<K> };
  /** The values the factory acts on: `global` with `workers` capped at `workers_cap`. */
  values: SettableValues;
  /** The per-project layers with the overrides applied, for settingsFor. */
  layers: SettingsLayers;
  /** Per project with a file block or a project override: the value and source of each key it sets. */
  projects: Record<string, Partial<Record<ProjectSettableKey, { value: number | Mode | boolean; source: "override" | "file" }>>>;
  /** Stored overrides that failed a check, with the reason. Their key keeps the file value. */
  ignored: IgnoredOverride[];
  /** The file's `max_workers` (else its `workers`, else 1): sizes the supervisor's index block, so no override goes above it. */
  workers_cap: number;
}

/**
 * A project's mode (design 03-risk): its own override, else the global override, else `manual`. `level`: the
 * override row's project ("" global) the mode is stored in, so a stop writes that row; null when none is stored.
 */
export function modeOf(r: ResolvedSettings, project: string): { mode: Mode; level: string | null } {
  if (r.projects[project]?.mode) return { mode: r.projects[project].mode.value as Mode, level: project };
  const g = r.global.mode;
  return { mode: g.value, level: g.source === "override" ? "" : null };
}
