// Known keys per factory.config.json level. loadConfig checks them right after the JSON parse, so a typo
// ("plugin" for "plugins", "hots" for "host") fails at load instead of silently falling back to a default.
// Only unknown keys are checked here; value and shape checks stay where they were.

import type { FileConfig } from "./load-config.js";
import { CLEANUP_KEYS, cleanupProblems } from "./cleanup/config.js";
import { SANDBOX_POOL_KEYS, sandboxPoolProblems } from "./impl/sandbox/pool-config.js";
import { BROWSER_KEYS, CAPABILITIES_KEYS, COORDINATION_KEYS, SKILL_IMPROVE_KEYS, TOOLCHAIN_KEYS, browserProblems, capabilitiesProblems, coordinationProblems, goldenConfig, skillImproveProblems } from "./core/config.js";
import { activityConfig } from "./activity/config.js";
import { CHAT_EVAL_KEYS, chatEvalProblems } from "./core/chat-eval.js";
import { pathCompanionProblems } from "./core/companions.js";
import { DISTILL_KEYS, IMPROVER_KEYS, improverProblems } from "./core/proposals.js";
import { packsProblems } from "./packs/packs.js";
import { PROJECT_SETTING_KEYS } from "./shared/project-settings.js";
import { VERDICT_SEVERITIES } from "./shared/verdict.js";
import { OPENAI_COMPATIBLE_KEYS, OPENAI_COMPATIBLE_MODELS_KEYS, openaiCompatibleProblems } from "./impl/openai/config.js";
import { SLACK_KEYS, slackConfigProblems } from "./impl/source/slack-config.js";
import { isRecord } from "./shared/is-record.js";
import { COMPUTER_KEYS, computerProblems } from "./computer/computer-run.js"; import { ConfigKeyError } from "./shared/config-errors.js";

/**
 * Top-level keys the core config reads that FileConfig (src/compose.ts) does not list. The coordination keys (FactoryConfig.coordination, design §5,
 * 2026-11-03, with `mechanical_paths` and `mechanical_weight` from issue #297, `hold_policy` and `hotspot_mode`
 * from issue #314, `conflict_window_days` from design 05-dependencies) are checked here at load
 * (`coordinationProblems`) and read by compose.ts through `coordinationConfig`. `cli_user` (issue #200): the factory user ID the
 * local CLI commands act as, read by src/core/config.ts. `capabilities` (design 08-settings, 2026-11-13): the skill folders the
 * Settings page's Capabilities list reads (`capabilitiesConfig`). `conflict_hotspot_threshold` (design 07-self-improvement): a settable key
 * the settings base reads from the file by name (`settingsBase`), checked as a positive integer (`parseSettable`). `golden`
 * (design 06-measurement, eval on change): the golden gate's replays and regression margin (`goldenConfig`); absent, it is off.
 * `improver` and `distill` (design 07-self-improvement, entity proposals): `max_proposals`, `schedule` and `min_cases` (`improverConfig`).
 * `cleanup` (design 08-cleanup): `enabled` and `keep_hours`, checked here (`cleanupProblems`), read by compose and the CLI (`cleanupConfig`).
 * `sandbox_pool` (design 05-sandbox): `size`, checked here (`sandboxPoolProblems`), read by the `pool` sandbox plugin (`sandboxPoolConfig`).
 * The six skill improvement keys (design 07-self-improvement, `SKILL_IMPROVE_KEYS`): checked here (`skillImproveProblems`), read by `skillImproveConfig`.
 * `chat_eval` (design 04-chat-agent): `schedule` "daily" turns on the controller's daily chat eval run, checked here
 * (`chatEvalProblems`), read by compose.ts (`chatEvalDaily`); absent, the run is off.
 * `computer` (design 05-computer-use): `banks`, the bank names whose window computer.run never acts on, checked here
 * (`computerProblems`), read by compose.ts (`computerBanks`); absent, no bank is listed.
 * `browser` (design 05-browser): `backend` and `allow`, checked here (`browserProblems`), read by `browserConfig`; the
 * backend name is selected by selectPlugins (src/plugins.ts); absent, no backend and no Browser tool.
 */
type CoreOnlyKey = "chat_eval" | "computer" | "browser" | "cli_user" | "capabilities" | "conflict_hotspot_threshold" | "golden" | "improver" | "distill" | "cleanup" | "sandbox_pool" | (typeof COORDINATION_KEYS)[number] | (typeof SKILL_IMPROVE_KEYS)[number];

export const TOP_LEVEL_KEYS = [
  "env",
  "store",
  "repo",
  "intake_label",
  "status_label_prefix",
  "branch_prefix",
  "dials",
  "floors",
  "plugins",
  "models",
  "model_by",
  "max_loops",
  "phases_auto_approve",
  "max_attempts",
  "max_restart",
  "retry_base_ms",
  "retry_max_ms",
  "auth_pause_ms",
  "max_diff_lines",
  "max_diff_files",
  "lease_ms",
  "heartbeat_ms",
  "tick_ms",
  "poll_interval_ms",
  "run_timeout_ms",
  "stall_ms",
  "first_output_ms",
  "stall_minutes",
  "probe_interval_ms",
  "alarm_repeat_count",
  "alarm_window_minutes",
  "alarm_restart_count",
  "agent_stop_checks",
  "workers",
  "max_workers",
  "state_dir",
  "worktrees_dir",
  "agent_git_identity",
  "ui",
  "updater",
  "github",
  "stats",
  "budgets",
  "budget_min_sample",
  "inbox_retention_days",
  "retention",
  "activity",
  "cleanup",
  "sandbox_pool",
  "outbound",
  "merge_queue",
  "hooks",
  "max_coordination_cost",
  "hotspot_paths",
  "hotspot_weight",
  "conflict_hotspot_threshold",
  "mechanical_paths",
  "generated",
  "generated_command",
  "mechanical_weight",
  "hold_policy",
  "hotspot_mode",
  "conflict_window_days",
  "tool_grants",
  "defaults",
  "projects",
  "openai_compatible",
  "slack",
  "path_companions",
  "cli_user",
  "toolchain",
  "read_only_inputs",
  "extra_deny_paths",
  "contexts",
  "packs",
  "calendar",
  "calendar_ids",
  "capabilities",
  "golden",
  "improver",
  "distill",
  "skill_improve_drop_margin",
  "skill_improve_stall_runs",
  "skill_improve_target",
  "skill_improve_noise",
  "skill_drafts_per_day",
  "skill_draft_token_budget",
  "chat_eval",
  "computer",
  "browser",
] as const satisfies readonly (keyof FileConfig | CoreOnlyKey)[];

// Fails typecheck when FileConfig gains a key that is not listed above.
type MissingTopLevel = Exclude<keyof FileConfig, (typeof TOP_LEVEL_KEYS)[number] | (typeof REMOVED_TOP_LEVEL_KEYS)[number]>;
const _allTopLevelListed: [MissingTopLevel] extends [never] ? true : false = true;
void _allTopLevelListed;

/**
 * Top-level keys no longer read (design 08-permissions, One owner): the owner check replaced the auth plugin choice
 * (`auth`) and the grants (`permissions`). A config that still has one loads, with one warning (removedKeysWarning).
 */
const REMOVED_TOP_LEVEL_KEYS = ["auth", "permissions"] as const;

/** The one warning for the removed keys a parsed config still has, naming each; null when it has none. */
export function removedKeysWarning(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  const found = REMOVED_TOP_LEVEL_KEYS.filter((k) => Object.hasOwn(raw, k));
  if (found.length === 0) return null;
  const names = found.map((k) => `"${k}"`).join(" and ");
  return `factory.config.json: ${names} ${found.length === 1 ? "is" : "are"} no longer read (one owner check decides every command); remove ${found.length === 1 ? "it" : "them"}`;
}

/** Store keys per store.type. A type not listed here (an unknown plugin) skips the store key check. */
export const STORE_KEYS: Readonly<Record<string, readonly string[]>> = {
  sqlite: ["type"],
};

const REPO_KEYS = ["owner", "name", "path", "base_branch", "install_command", "install_commands", "test_command", "check_commands", "ui_check", "check_tz", "restart_command", "health_command", "test_selection", "full_suite_every_merges", "full_suite_max_wait_minutes"] as const satisfies readonly (keyof FileConfig["repo"])[];
const DIALS_KEYS = ["spec_gate_min_tier", "auto_merge_max_tier"] as const satisfies readonly (keyof FileConfig["dials"])[];
const FLOOR_KEYS = ["prefix", "tier"] as const satisfies readonly (keyof NonNullable<FileConfig["floors"]>[number])[];
const MODELS_KEYS = ["cheap", "standard", "strong"] as const satisfies readonly (keyof FileConfig["models"])[];
const AGENT_GIT_IDENTITY_KEYS = ["name", "email"] as const satisfies readonly (keyof FileConfig["agent_git_identity"])[];
const UI_KEYS = ["port", "user_id"] as const satisfies readonly (keyof NonNullable<FileConfig["ui"]>)[];
const UPDATER_KEYS = ["auto_migrate", "code_update_interval_ms"] as const satisfies readonly (keyof NonNullable<FileConfig["updater"]>)[];
const GITHUB_KEYS = ["min_remaining", "budget_share", "history_since"] as const satisfies readonly (keyof NonNullable<FileConfig["github"]>)[];
const STATS_KEYS = ["weights", "min_sample"] as const satisfies readonly (keyof NonNullable<FileConfig["stats"]>)[];
const RETENTION_KEYS = ["outbox_days", "commands_days", "records_days", "raw_records_days"] as const satisfies readonly (keyof NonNullable<FileConfig["retention"]>)[];
const GOLDEN_KEYS = ["replays", "regression_margin"] as const;
const ACTIVITY_KEYS = ["retention_days", "skip_hosts", "allow_hosts"] as const satisfies readonly (keyof NonNullable<FileConfig["activity"]>)[];
const PACKS_KEYS = ["order", "org", "auto_approve_read_only"] as const satisfies readonly (keyof NonNullable<FileConfig["packs"]>)[];

/** A suggestion is offered only within this edit distance. */
const SUGGEST_MAX_DISTANCE = 2;

/** Levenshtein edit distance (insert, delete, substitute; each costs 1). */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** The valid key closest to `key` if it is within SUGGEST_MAX_DISTANCE; ties go to the earlier key. */
export function closestKey(key: string, valid: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = SUGGEST_MAX_DISTANCE + 1;
  for (const v of valid) {
    const d = editDistance(key, v);
    if (d < bestDistance) {
      best = v;
      bestDistance = d;
    }
  }
  return best;
}

/** `; did you mean "x"?` when a valid key is close, else "". */
export function suggestion(key: string, valid: readonly string[]): string {
  const best = closestKey(key, valid);
  return best === undefined ? "" : `; did you mean ${JSON.stringify(best)}?`;
}

/**
 * Every unknown key at every level of a parsed factory.config.json, as messages. Values that are not
 * objects where an object belongs are skipped: shape errors are reported by the later checks. `plugins`
 * keys are checked by selectPlugins (src/plugins.ts).
 */
export function unknownConfigKeys(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const problems: string[] = [];
  const check = (obj: unknown, path: string, what: string, valid: readonly string[]) => {
    if (!isRecord(obj)) return;
    for (const key of Object.keys(obj)) {
      if (valid.includes(key)) continue;
      const at = path === "" ? key : `${path}.${key}`;
      problems.push(`unknown config key "${key}" at ${at}; valid ${what} keys: ${valid.join(", ")}${suggestion(key, valid)}`);
    }
  };
  // A removed key is not unknown: it loads with removedKeysWarning's warning instead.
  const removed: readonly string[] = REMOVED_TOP_LEVEL_KEYS;
  check(Object.fromEntries(Object.entries(raw).filter(([k]) => !removed.includes(k))), "", "top-level", TOP_LEVEL_KEYS);
  const store = raw.store;
  if (isRecord(store) && typeof store.type === "string" && Object.hasOwn(STORE_KEYS, store.type)) {
    check(store, "store", `store (type "${store.type}")`, STORE_KEYS[store.type]!);
  }
  // Each floors entry, wherever floors may be set: top level, `defaults`, a project block.
  const checkFloorEntries = (block: unknown, path: string) => {
    if (!isRecord(block) || !Array.isArray(block.floors)) return;
    block.floors.forEach((f, i) => check(f, `${path}floors[${i}]`, "floors entry", FLOOR_KEYS));
  };
  check(raw.repo, "repo", "repo", REPO_KEYS);
  check(raw.dials, "dials", "dials", DIALS_KEYS);
  checkFloorEntries(raw, "");
  check(raw.models, "models", "models", MODELS_KEYS);
  check(raw.agent_git_identity, "agent_git_identity", "agent_git_identity", AGENT_GIT_IDENTITY_KEYS);
  check(raw.ui, "ui", "ui", UI_KEYS);
  check(raw.updater, "updater", "updater", UPDATER_KEYS);
  check(raw.github, "github", "github", GITHUB_KEYS);
  check(raw.stats, "stats", "stats", STATS_KEYS);
  check(raw.openai_compatible, "openai_compatible", "openai_compatible", OPENAI_COMPATIBLE_KEYS);
  if (isRecord(raw.openai_compatible)) {
    check(raw.openai_compatible.models, "openai_compatible.models", "openai_compatible.models", OPENAI_COMPATIBLE_MODELS_KEYS);
  }
  check(raw.slack, "slack", "slack", SLACK_KEYS);
  check(raw.toolchain, "toolchain", "toolchain", TOOLCHAIN_KEYS);
  check(raw.packs, "packs", "packs", PACKS_KEYS);
  check(raw.retention, "retention", "retention", RETENTION_KEYS);
  check(raw.activity, "activity", "activity", ACTIVITY_KEYS);
  check(raw.cleanup, "cleanup", "cleanup", CLEANUP_KEYS);
  check(raw.sandbox_pool, "sandbox_pool", "sandbox_pool", SANDBOX_POOL_KEYS);
  check(raw.capabilities, "capabilities", "capabilities", CAPABILITIES_KEYS);
  check(raw.golden, "golden", "golden", GOLDEN_KEYS);
  check(raw.improver, "improver", "improver", IMPROVER_KEYS);
  check(raw.distill, "distill", "distill", DISTILL_KEYS);
  check(raw.chat_eval, "chat_eval", "chat_eval", CHAT_EVAL_KEYS);
  check(raw.computer, "computer", "computer", COMPUTER_KEYS);
  check(raw.browser, "browser", "browser", BROWSER_KEYS);
  if (isRecord(raw.stats)) check(raw.stats.weights, "stats.weights", "stats.weights", VERDICT_SEVERITIES);
  // Per-project settings (design 2026-11-01): `defaults` and each project block take only the per-project
  // keys. Anything else in a project (dials, plugins, repo, budget_min_sample, a guard) is an unknown key.
  check(raw.defaults, "defaults", "defaults", PROJECT_SETTING_KEYS);
  checkFloorEntries(raw.defaults, "defaults.");
  if (isRecord(raw.projects)) {
    for (const [id, block] of Object.entries(raw.projects)) {
      const at = `projects[${JSON.stringify(id)}]`;
      check(block, at, `project ${JSON.stringify(id)}`, PROJECT_SETTING_KEYS);
      checkFloorEntries(block, `${at}.`);
    }
  }
  return problems;
}

/** Throws one ConfigKeyError listing every unknown key, or returns. */
export function checkConfigKeys(raw: unknown): void {
  // The coordination values too (design §5, 2026-11-03): a zero or non-numeric threshold fails at load.
  // The openai_compatible block's values too: base_url and the three model names.
  // The path_companions entries too (design 04-triage.md): each bad entry names its index.
  // The packs order and org path too (design 11-packs.md).
  const problems = [
    ...unknownConfigKeys(raw),
    ...coordinationProblems(raw),
    ...openaiCompatibleProblems(raw),
    ...slackConfigProblems(raw),
    ...pathCompanionProblems(raw),
    ...packsProblems(raw),
    ...capabilitiesProblems(raw),
    ...goldenProblems(raw),
    ...activityProblems(raw),
    ...improverProblems(raw),
    ...skillImproveProblems(raw),
    ...cleanupProblems(raw),
    ...sandboxPoolProblems(raw),
    ...chatEvalProblems(raw),
    ...computerProblems(raw),
    ...browserProblems(raw),
  ];
  if (problems.length > 0) throw new ConfigKeyError(problems);
}

/** The `activity` block's value problem (activityConfig's refusal, design 08-activity), or none. */
function activityProblems(raw: unknown): string[] {
  try {
    activityConfig(isRecord(raw) ? raw.activity : undefined);
    return [];
  } catch (err) {
    return [(err as Error).message];
  }
}

/** The `golden` block's value problem (goldenConfig's refusal), or none. */
function goldenProblems(raw: unknown): string[] {
  try {
    goldenConfig(raw);
    return [];
  } catch (err) {
    return [(err as Error).message];
  }
}

