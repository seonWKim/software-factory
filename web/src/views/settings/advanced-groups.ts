import type { MessageKey } from "../../i18n/en.js";

/**
 * The Advanced tab's groups, by what the owner wants to change, in the order the page shows them (owner request
 * 2026-12-05, "I don't know what they even mean and how to configure them"): each is a Card with a one-line intro;
 * "internals" is the collapsed one (design 09-dashboard-settings).
 */
export const ADVANCED_GROUPS = [
  { id: "speed", title: "settings.groupSpeed", intro: "settings.groupSpeedIntro" },
  { id: "cost", title: "settings.groupCost", intro: "settings.groupCostIntro" },
  { id: "safety", title: "settings.groupSafety", intro: "settings.groupSafetyIntro" },
  { id: "recovery", title: "settings.groupRecovery", intro: "settings.groupRecoveryIntro" },
  { id: "notices", title: "settings.groupNotices", intro: "settings.groupNoticesIntro" },
  { id: "context", title: "settings.groupContext", intro: "settings.groupContextIntro" },
  { id: "internals", title: "settings.groupInternals", intro: "settings.groupInternalsIntro" },
] as const satisfies readonly { id: string; title: MessageKey; intro: MessageKey }[];

type AdvancedGroupId = (typeof ADVANCED_GROUPS)[number]["id"];

/**
 * Each settable key's group, listed in the order the page shows them, most used first. A key not named here falls to
 * the end of Safety and approvals, so a new key still shows; the group test in tests/ui-settings-page.test.tsx fails
 * until the key is listed once, in the group it belongs to.
 */
export const GROUP_KEYS: Readonly<Record<AdvancedGroupId, readonly string[]>> = {
  speed: ["workers", "project_workers", "test_slots", "worker_kinds"],
  cost: ["spend.daily_budget_usd", "spend.weekly_budget_usd", "spend.coordinator_daily_usd", "models", "model_by"],
  safety: [
    // How far the factory goes on its own.
    "mode", "auto_merge_max_tier", "permission_mode", "permission_window", "hold_policy", "phases_auto_approve", "coordinator", "standing_approvals.threshold",
    // How big a change may be and what a run may touch; which issues it takes.
    "max_diff_lines", "max_diff_files", "auto_grant_test_paths", "test_globs", "tool_grants", "intake_label",
  ],
  recovery: [
    // Tries and waits, then the time limits of one run, then alarms.
    "max_attempts", "max_loops", "max_restart", "retry_base_ms", "retry_max_ms", "auth_pause_ms",
    "run_timeout_ms", "first_output_ms", "stall_minutes", "stall_ms", "agent_stop_check_ms",
    "alarm_repeat_count", "alarm_window_minutes", "alarm_restart_count", "conflict_hotspot_threshold",
    "host_swap_limit_pct", "host_swap_samples", "host_process_limit_gb", "host_process_growth_gb_per_day", "host_samples_retention_days",
    "session_idle_hours",
  ],
  notices: ["notice_kinds", "quiet_hours", "review_time", "summary_morning_time", "summary_evening_time", "notify_channels", "message_style", "appearance", "suggestions_max_per_run", "suggestions_window_days"],
  context: ["contexts", "contexts_enabled", "activity.steps_hosts", "activity.steps_scope", "integrations", "calendar"],
  internals: ["lease_ms", "heartbeat_ms", "tick_ms", "poll_interval_ms", "probe_interval_ms", "max_coordination_cost", "hotspot_weight", "mechanical_weight"],
};

/** A key's place in its group (its index in GROUP_KEYS); a key not listed sorts last. */
export function keyRank(key: string): number {
  const i = GROUP_KEYS[groupOf(key)].indexOf(key);
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}

/** The group a key sits in. */
export function groupOf(key: string): AdvancedGroupId {
  return ADVANCED_GROUPS.find((g) => GROUP_KEYS[g.id].includes(key))?.id ?? "safety";
}

/** A catalog `applies` text as one of the owner's three phrases (design 09-dashboard-settings); the catalog's own text is not shown. */
const APPLIES_WORDS: Readonly<Record<string, MessageKey>> = {
  "the next load of the Tasks page": "settings.appliesNow",
  "the next model call": "settings.appliesNow",
  "the next tick": "settings.appliesMinute",
  "the worker pool's next tick": "settings.appliesMinute",
  "the worker's next claim": "settings.appliesMinute",
  "the next tick (the controller's next sync)": "settings.appliesMinute",
  "the next tick, and the next Rules page request": "settings.appliesMinute",
  "the next alarm step (each poll)": "settings.appliesMinute",
  "the next notifications pass (each poll)": "settings.appliesMinute",
  "the next stall pause or probe": "settings.appliesMinute",
  "the next forge auth pause": "settings.appliesMinute",
  "the controller's next decision": "settings.appliesMinute",
  "the controller's next needs-human stop": "settings.appliesMinute",
  "the controller's next spec approval": "settings.appliesMinute",
  "the controller's next spec approval or merge": "settings.appliesMinute",
  "the controller's next merge": "settings.appliesMinute",
};

/** The phrase for a catalog `applies` text; anything else (a run, a claim, an item) starts with the next task. */
export function appliesKey(applies: string | null): MessageKey {
  return (applies !== null && APPLIES_WORDS[applies]) || "settings.appliesTask";
}
