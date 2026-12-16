import { gateEntryConfig, nonEmptyStrings } from "../shared/checks.js"; import { commandText } from "../shared/checks.js"; 
import { enabledContexts } from "./contexts.js"; import { type ContextEntry } from "../shared/config-types.js";
import { DEFAULT_COORDINATION, parseHoldPolicy } from "./coordination.js"; import { type CoordinationSettings, type HotspotMode, HOTSPOT_MODES } from "../shared/stores/coordination.js";

import { isUnder, normalize } from "../shared/tools/paths.js";
import type { RunKind } from "../shared/types.js";
import type { ToolBroker } from "../shared/tool-broker.js";
import agentStopCheck from "../worker/settings/agent-stop-check-ms.setting.js"; import stallMs from "../worker/settings/stall-ms.setting.js"; import { type UiCheck } from "../shared/ui-check.js"; import { GRANT_RUN_KINDS, type GrantRunKind, type LoadedConfig, type RetentionDays, type ToolGrants } from "../shared/config-types.js";

/**
 * A `tool_grants` name for a pack entry (design 11-packs): `pack:tool:<name>` or `pack:mcp_server:<name>`. Not a
 * broker tool, so startup does not check it against the broker; the worker's grant check decides it per run.
 */
export const PACK_GRANT = /^pack:(tool|mcp_server):(\S+)$/;

/** The tool names granted to one run kind; none when config grants none or the kind has no entry. */
export function grantsFor(grants: ToolGrants | undefined, kind: RunKind): readonly string[] {
  return (GRANT_RUN_KINDS as readonly RunKind[]).includes(kind) ? (grants?.[kind as GrantRunKind] ?? []) : [];
}

/**
 * The `tool_grants` key of factory.config.json, checked against the broker built at startup (not in loadConfig:
 * the broker's tool list comes from its plugin). Absent: undefined, so every run gets an empty grant list. Fails
 * with every problem at once, one per line: a key that is not a run kind (the error lists the run kinds), a tool
 * the broker does not list, or one that is not read-only (both list the valid read-only tool names).
 */
export function toolGrantsConfig(raw: unknown, broker: Pick<ToolBroker, "allTools">, brokerName = "configured"): ToolGrants | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`tool_grants must be an object mapping a run kind (${GRANT_RUN_KINDS.join(", ")}) to a list of broker tool names`);
  }
  const tools = broker.allTools();
  const readOnly = tools.filter((t) => t.read_only).map((t) => t.name);
  const valid = `valid read-only tools of the ${brokerName} broker: ${readOnly.length > 0 ? readOnly.join(", ") : "(none)"}`;
  const problems: string[] = [];
  const out: ToolGrants = {};
  for (const [kind, names] of Object.entries(raw as Record<string, unknown>)) {
    if (!(GRANT_RUN_KINDS as readonly string[]).includes(kind)) {
      problems.push(`tool_grants key ${JSON.stringify(kind)} is not a run kind; run kinds: ${GRANT_RUN_KINDS.join(", ")}`);
      continue;
    }
    if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && n !== "")) {
      problems.push(`tool_grants.${kind} must be a list of broker tool names; ${valid}`);
      continue;
    }
    for (const name of names as string[]) {
      if (name.startsWith("pack:")) {
        if (!PACK_GRANT.test(name)) problems.push(`tool_grants.${kind} grants ${JSON.stringify(name)}: a pack entry is pack:tool:<name> or pack:mcp_server:<name>`);
        continue;
      }
      const tool = tools.find((t) => t.name === name);
      if (!tool) problems.push(`tool_grants.${kind} grants ${JSON.stringify(name)}, which the ${brokerName} broker does not list; ${valid}`);
      else if (!tool.read_only) problems.push(`tool_grants.${kind} grants ${JSON.stringify(name)}, which is not read-only (only read-only tools may be granted); ${valid}`);
    }
    out[kind as GrantRunKind] = [...new Set(names as string[])];
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return out;
}

/**
 * The runtime `tool_grants` setting's value (design 08-settings, 2026-11-13): the same shape as the file key, checked
 * without the broker, which only the worker builds. A name the broker does not list, or one that is not read-only,
 * reaches no agent: the run's tool gate lists and calls only granted read-only tools the broker serves.
 */
export function toolGrantsShape(raw: unknown): ToolGrants {
  const shape = `tool_grants must be an object mapping a run kind (${GRANT_RUN_KINDS.join(", ")}) to a list of tool names`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(shape);
  const out: ToolGrants = {};
  for (const [kind, names] of Object.entries(raw as Record<string, unknown>)) {
    if (!(GRANT_RUN_KINDS as readonly string[]).includes(kind)) throw new Error(`tool_grants key ${JSON.stringify(kind)} is not a run kind; run kinds: ${GRANT_RUN_KINDS.join(", ")}`);
    if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && n.trim() !== "")) throw new Error(`tool_grants.${kind} must be a list of tool names`);
    const bad = (names as string[]).find((n) => n.startsWith("pack:") && !PACK_GRANT.test(n));
    if (bad !== undefined) throw new Error(`tool_grants.${kind} grants ${JSON.stringify(bad)}: a pack entry is pack:tool:<name> or pack:mcp_server:<name>`);
    out[kind as GrantRunKind] = [...new Set(names as string[])];
  }
  return out;
}

export const CAPABILITIES_KEYS = ["skill_folders"] as const; // The `capabilities` block's keys (design 08-settings, 2026-11-13).
export { SKILL_IMPROVE_DEFAULTS, SKILL_IMPROVE_KEYS, skillImproveConfig, skillImproveProblems } from "./skill-improve-config.js"; // Design 07-self-improvement; folders: capabilities.skill_folders.

/**
 * `capabilities` from factory.config.json: `skill_folders`, the folders whose skills the Settings page lists (a
 * leading `~` is the owner's HOME, a relative path is taken from the config's folder). Absent: none, and nothing
 * fails. A folder that is missing when read lists no skills.
 */
export function capabilitiesConfig(raw: unknown): { skill_folders: readonly string[] } {
  const problems = capabilitiesProblems(raw);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const block = (raw as { capabilities?: { skill_folders?: string[] } } | null)?.capabilities;
  return { skill_folders: block?.skill_folders ?? [] };
}

/** What is wrong with the `capabilities` block, one line each; [] when it is absent or right. */
export function capabilitiesProblems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const block = (raw as Record<string, unknown>).capabilities;
  if (block === undefined) return [];
  if (typeof block !== "object" || block === null || Array.isArray(block)) return ["capabilities must be an object with skill_folders"];
  const folders = (block as Record<string, unknown>).skill_folders;
  if (folders === undefined) return [];
  if (!Array.isArray(folders) || !folders.every((f) => typeof f === "string" && f.trim() !== "")) return ["capabilities.skill_folders must be a list of folder paths"];
  return [];
}

export const BROWSER_KEYS = ["backend", "allow"] as const; // The `browser` block's keys (design 05-browser).

/**
 * `browser` from factory.config.json (design 05-browser): `backend`, the BrowserBackend plugin name (absent or "none":
 * no backend, so no Browser tool), and `allow`, the hosts besides localhost whose pages may write (default none).
 * The plugin name itself is checked against the registry by selectPlugins (src/plugins.ts).
 */
export function browserConfig(raw: unknown): { backend: string | null; allow: readonly string[] } {
  const problems = browserProblems(raw);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const block = (raw as { browser?: { backend?: string; allow?: string[] } } | null)?.browser;
  const backend = block?.backend === undefined || block.backend === "none" ? null : block.backend;
  return { backend, allow: block?.allow ?? [] };
}

/** What is wrong with the `browser` block, one line each; [] when it is absent or right. */
export function browserProblems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const block = (raw as Record<string, unknown>).browser;
  if (block === undefined) return [];
  if (typeof block !== "object" || block === null || Array.isArray(block)) return ["browser must be an object with backend and allow"];
  const { backend, allow } = block as Record<string, unknown>;
  const problems: string[] = [];
  if (backend !== undefined && (typeof backend !== "string" || backend.trim() === "")) problems.push('browser.backend must be a plugin name, or "none"');
  if (allow !== undefined && (!Array.isArray(allow) || !allow.every((h) => typeof h === "string" && /^[a-z0-9.-]+$/i.test(h)))) {
    problems.push("browser.allow must be a list of host names, such as example.com");
  }
  return problems;
}

/** `golden` (design 06-measurement): null (off) when absent; else replays (integer ≥ 1, default 1) and regression_margin (0 to 1, default 0.05); any other value throws, failing startup. */
export function goldenConfig(raw: unknown): { replays: number; regression_margin: number } | null {
  const g = (raw as { golden?: unknown } | null)?.golden, { replays = 1, regression_margin = 0.05 } = (typeof g === "object" && g !== null && !Array.isArray(g) ? g : { replays: g === undefined ? 1 : NaN }) as Record<string, unknown>;
  if (!Number.isInteger(replays) || (replays as number) < 1 || typeof regression_margin !== "number" || !(regression_margin >= 0 && regression_margin <= 1)) throw new Error("golden must be an object whose replays is an integer ≥ 1 (default 1) and whose regression_margin is a number from 0 to 1 (default 0.05)");
  return g === undefined ? null : { replays: replays as number, regression_margin };
}

/** The paths a `repo.ui_check` without `paths` watches: the dashboard's sources. */
const UI_CHECK_DEFAULT_PATHS: readonly string[] = ["web/", "src/ui/"];

/**
 * `repo.ui_check` (design §4, UI check at merge): absent → nothing (off). Otherwise an object with `command`, a gate
 * entry (gateEntryConfig: an argv, or `{ dir, argv }` to run it in a folder), and `paths`, a non-empty list of
 * non-empty path prefixes (absent: UI_CHECK_DEFAULT_PATHS), and no other key; any other value fails startup naming the key.
 */
export function uiCheckConfig(value: unknown): { ui_check?: UiCheck } {
  if (value === undefined) return {};
  const argv = '["npm", "run", "check:responsive"]';
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`repo.ui_check must be an object with a command and optional path prefixes, e.g. { "command": ${argv}, "paths": ["web/", "src/ui/"] }`);
  }
  const { command, paths, ...rest } = value as { command?: unknown; paths?: unknown };
  const extra = Object.keys(rest);
  if (extra.length > 0) throw new Error(`repo.ui_check has unknown keys ${extra.join(", ")}; valid keys: command, paths`);
  const entry = gateEntryConfig("repo.ui_check.command", command, argv);
  if (paths !== undefined && !nonEmptyStrings(paths)) {
    throw new Error(`repo.ui_check.paths must be a non-empty list of non-empty path prefixes, e.g. ${JSON.stringify(UI_CHECK_DEFAULT_PATHS)}`);
  }
  return { ui_check: { command: entry, paths: [...(paths ?? UI_CHECK_DEFAULT_PATHS)] } };
}

/** The prompts' `{{ui_check}}` sentence (design §4): with a `repo.ui_check`, it runs at merge and is no missing work; none: "". */
export function uiCheckSentence(ui: UiCheck | undefined): string {
  return ui
    ? ` The project's UI check, \`${commandText(ui.command)}\`, runs at merge, on the merged commit, where a browser can start, never in this sandbox. Not running it here is not work to report as missing or as unverified.`
    : "";
}

/** The keys of the `toolchain` block. */
export const TOOLCHAIN_KEYS = ["caches", "env", "warm_command"] as const;

/**
 * Each read-only folder (a toolchain cache or a read-only input) that cannot be read safely, with the denied path
 * it overlaps: the folder is that path, lies inside it, or holds it (the secret file's folder is a `deny_paths`
 * entry). One entry per pair; `index` is the folder's place in `paths`. Both lists normalized.
 */
export function readOnlyOverlaps(
  paths: readonly string[],
  denied: readonly string[],
): { index: number; path: string; denied: string }[] {
  return paths.flatMap((path, index) =>
    denied.filter((d) => isUnder(path, d) || isUnder(d, path)).map((d) => ({ index, path, denied: d })),
  );
}

/** What a read-only folder list is checked with: the HOME expansion of a configured path, and the denied paths. */
interface ReadOnlyContext {
  expand: (path: string) => string;
  deny_paths: readonly string[];
}

/**
 * A list of read-only folders (`toolchain.caches`, `read_only_inputs`; design 05-sandbox.md): each an absolute
 * folder after `ctx.expand` (the composition root's leading-`~` expansion to the owner's HOME), normalized, none
 * overlapping a `deny_paths` entry in either direction. Each problem is pushed onto `problems`, naming
 * `key[index]` and, for an overlap, both paths.
 */
export function readOnlyFolders(
  key: string,
  raw: unknown,
  ctx: ReadOnlyContext,
  problems: string[],
): string[] {
  if (!Array.isArray(raw)) {
    problems.push(`${key} must be a list of absolute folders`);
    return [];
  }
  const folders: string[] = [];
  (raw as unknown[]).forEach((c, i) => {
    const expanded = typeof c === "string" ? ctx.expand(c) : c;
    if (typeof expanded !== "string" || !expanded.startsWith("/")) {
      problems.push(`${key}[${i}] must be an absolute folder (or start with ~/), got ${JSON.stringify(c) ?? String(c)}`);
    } else folders.push(normalize(expanded));
  });
  for (const o of readOnlyOverlaps(folders, ctx.deny_paths.map((d) => normalize(d)))) {
    problems.push(`${key}[${o.index}] ${o.path} overlaps the denied path ${o.denied}`);
  }
  return folders;
}

/**
 * `read_only_inputs` from factory.config.json (design 05-sandbox.md): absent → undefined (no input folder).
 * Otherwise the folders the agents may read and never write, with the caches' rules (`readOnlyFolders`). Every
 * problem fails startup at once, one per line.
 */
export function readOnlyInputsConfig(raw: unknown, ctx: ReadOnlyContext): string[] | undefined {
  if (raw === undefined) return undefined;
  const problems: string[] = [];
  const inputs = readOnlyFolders("read_only_inputs", raw, ctx, problems);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return inputs;
}

/** The contexts a triage or implement step mounts read-only (design 05-sandbox.md): `contexts` (the runtime list, else the file's) on after `switches` (contexts_enabled), less each overlapping a denied path, which `skipped` gets; none for another role. */
export function runContexts(role: string, cfg: Pick<LoadedConfig, "contexts" | "deny_paths">, contexts: readonly ContextEntry[] | null, switches: Readonly<Record<string, boolean>>, skipped: (c: ContextEntry, denied: string) => void): ContextEntry[] {
  if (!["triage", "implement"].includes(role)) return [];
  return enabledContexts(contexts ?? cfg.contexts ?? [], switches).filter((c) => {
    const denied = readOnlyOverlaps([normalize(c.path)], cfg.deny_paths.map((d) => normalize(d)))[0]?.denied;
    if (denied !== undefined) skipped(c, denied);
    return denied === undefined;
  });
}

/**
 * The run spec's read-only fields (design 05-sandbox.md): `readable_paths`, the toolchain caches, the read-only inputs, then
 * `contexts` (the folders runContexts mounts), and the toolchain's `toolchain_env`. Each is left out when nothing configures it.
 */
export function readOnlyRunFields(cfg: Pick<LoadedConfig, "toolchain" | "read_only_inputs">, contexts: readonly string[] = []): { readable_paths?: string[]; toolchain_env?: Readonly<Record<string, string>> } {
  const { toolchain, read_only_inputs: inputs } = cfg;
  return {
    ...(toolchain || inputs || contexts.length > 0 ? { readable_paths: [...(toolchain?.caches ?? []), ...(inputs ?? []), ...contexts] } : {}),
    ...(toolchain ? { toolchain_env: toolchain.env } : {}),
  };
}

/** The `retention` defaults: delivered outbox rows and handled commands 30 days, records 90, inbound's raw records 7. */
export const RETENTION_DEFAULTS: RetentionDays = { outbox_days: 30, commands_days: 30, records_days: 90, raw_records_days: 7 };

/** The warning a config with the old top-level key loads with (design 08-retention: deprecated, removal plan there). */
export const INBOX_RETENTION_DEPRECATED = "inbox_retention_days is deprecated: set retention.raw_records_days instead";

/**
 * The `retention` block: each absent key its default; a value that is not an integer of 0 or more fails startup.
 * The old top-level `inbox_retention_days` (a positive integer) still sets raw_records_days when the block does not,
 * with a warning; when both are set the block wins.
 */
export function retentionConfig(raw: unknown, inbox_retention_days?: unknown, warn: (message: string) => void = console.warn): RetentionDays {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error("retention must be an object");
  const block = (raw ?? {}) as Record<string, unknown>;
  const out: Record<string, number> = { ...RETENTION_DEFAULTS };
  for (const key of Object.keys(RETENTION_DEFAULTS)) {
    const v = block[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new Error(`retention.${key} must be an integer of 0 or more (0 keeps forever)`);
    out[key] = v;
  }
  const old = inbox_retention_days;
  if (old !== undefined) {
    if (typeof old !== "number" || !Number.isInteger(old) || old < 1) throw new Error("inbox_retention_days must be a positive integer");
    if (block.raw_records_days === undefined) out.raw_records_days = old;
    warn(block.raw_records_days === undefined ? INBOX_RETENTION_DEPRECATED : `${INBOX_RETENTION_DEPRECATED} (retention.raw_records_days is set and wins)`);
  }
  return out as unknown as RetentionDays;
}

/** The alarm keys when factory.config.json gives none (design 05-alarms). */
export const ALARM_DEFAULTS = { alarm_repeat_count: 3, alarm_window_minutes: 60, alarm_restart_count: 5 } as const;
/** The gate Stop check's limit when a run spec gives no `stop_check_ms` (design §4): the setting file's default. */
export const AGENT_STOP_CHECK_MS_DEFAULT = agentStopCheck.default!;

/** `stall_ms` (its setting file's default), `first_output_ms` and `probe_interval_ms` when factory.config.json gives none (design §5 Restarts). */
export const STALL_DEFAULTS = { stall_ms: stallMs.default!, first_output_ms: 180_000, stall_minutes: 20, probe_interval_ms: 600_000 } as const;

/** The coordination keys of factory.config.json (design §5, 2026-11-03). */
export const COORDINATION_KEYS = ["max_coordination_cost", "hotspot_paths", "hotspot_weight", "mechanical_paths", "mechanical_weight", "generated", "generated_command", "hold_policy", "hotspot_mode", "conflict_window_days"] as const;

/**
 * The coordination settings from the top level of factory.config.json, or why they are invalid. Each key is
 * optional (absent: its default). `max_coordination_cost` and `hotspot_weight` must be numbers above 0; zero,
 * a negative or a non-numeric value fails at startup, like the other numeric keys. `hotspot_paths` is a list of
 * non-empty paths (a folder ends in `/`), and so is `mechanical_paths`. `mechanical_weight` must be a number above
 * 0 and below 1.0 (issue #297): a mechanical path weighs less than any ordinary shared file. `hold_policy` is
 * checked by `parseHoldPolicy`, and `hotspot_mode` is `policy` or `hold` (issue #314). `conflict_window_days`
 * (design 05-dependencies) must be a positive integer.
 */
export function coordinationProblems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of ["max_coordination_cost", "hotspot_weight"] as const) {
    const v = r[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      problems.push(`${key} must be a number above 0 (got ${JSON.stringify(v) ?? String(v)})`);
    }
  }
  const mw = r.mechanical_weight;
  if (mw !== undefined && (typeof mw !== "number" || !Number.isFinite(mw) || mw <= 0 || mw >= 1)) {
    problems.push(`mechanical_weight must be a number above 0 and below 1.0 (got ${JSON.stringify(mw) ?? String(mw)})`);
  }
  for (const key of ["hotspot_paths", "mechanical_paths", "generated"] as const) {
    const h = r[key];
    if (h !== undefined && (!Array.isArray(h) || !h.every((p) => typeof p === "string" && p.trim() !== ""))) {
      problems.push(`${key} must be a list of non-empty paths`);
    }
  }
  const gc = r.generated_command;
  if (gc !== undefined && (!Array.isArray(gc) || gc.length === 0 || !gc.every((a) => typeof a === "string" && a.trim() !== ""))) {
    problems.push("generated_command must be a non-empty list of non-empty strings (an argv)");
  }
  if (r.hold_policy !== undefined) {
    try {
      parseHoldPolicy(r.hold_policy);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  if (r.hotspot_mode !== undefined && !(HOTSPOT_MODES as readonly unknown[]).includes(r.hotspot_mode)) {
    problems.push(`hotspot_mode must be ${HOTSPOT_MODES.map((m) => `"${m}"`).join(" or ")} (got ${JSON.stringify(r.hotspot_mode) ?? String(r.hotspot_mode)})`);
  }
  const days = r.conflict_window_days;
  if (days !== undefined && (typeof days !== "number" || !Number.isInteger(days) || days < 1)) {
    problems.push(`conflict_window_days must be a positive integer (got ${JSON.stringify(days) ?? String(days)})`);
  }
  return problems;
}

/** The checked coordination settings; throws the first problem `coordinationProblems` finds. */
export function coordinationConfig(raw: unknown): CoordinationSettings {
  const problems = coordinationProblems(raw);
  if (problems.length > 0) throw new Error(problems[0]);
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    max_cost: (r.max_coordination_cost as number | undefined) ?? DEFAULT_COORDINATION.max_cost,
    hotspots: (r.hotspot_paths as string[] | undefined) ?? DEFAULT_COORDINATION.hotspots,
    hotspot_weight: (r.hotspot_weight as number | undefined) ?? DEFAULT_COORDINATION.hotspot_weight,
    mechanical: (r.mechanical_paths as string[] | undefined) ?? DEFAULT_COORDINATION.mechanical,
    mechanical_weight: (r.mechanical_weight as number | undefined) ?? DEFAULT_COORDINATION.mechanical_weight,
    ...(r.generated === undefined ? {} : { generated: r.generated as string[] }),
    ...(r.generated_command === undefined ? {} : { generated_command: r.generated_command as string[] }),
    hold_policy: r.hold_policy === undefined ? DEFAULT_COORDINATION.hold_policy : parseHoldPolicy(r.hold_policy),
    hotspot_mode: (r.hotspot_mode as HotspotMode | undefined) ?? DEFAULT_COORDINATION.hotspot_mode,
    conflict_window_days: (r.conflict_window_days as number | undefined) ?? DEFAULT_COORDINATION.conflict_window_days,
  };
}

/** `merge_queue.push_base` (design 05-sources, Local items): absent means off, otherwise true or false or startup fails. */
export function mergeQueuePushBase(mergeQueue: { push_base?: unknown } | undefined): boolean {
  const v = mergeQueue?.push_base;
  if (v !== undefined && typeof v !== "boolean") throw new Error("merge_queue.push_base must be true or false");
  return v === true;
}
