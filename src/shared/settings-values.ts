// A setting's effective value through its layers: built in, global config, project, learned (design 06-settings). Pure; src/core/settings.ts reads and writes the layers.

import { PROJECT_SETTING_KEYS, loosening, type ProjectSettingKey, type ProjectSettings } from "./project-settings.js";
import type { RunId, Timestamp } from "./types.js";
import { DIFF_LIMIT_DEFAULTS } from "./diff-gate.js";

/** Where an effective value came from, highest priority first. */
export const SETTING_LAYERS = ["learned", "project", "defaults", "built-in"] as const;

export type SettingLayer = (typeof SETTING_LAYERS)[number];

export const BUILT_IN_SETTINGS: Readonly<ProjectSettings> = Object.freeze({
  max_attempts: 3,
  max_diff_lines: DIFF_LIMIT_DEFAULTS.max_diff_lines,
  max_diff_files: DIFF_LIMIT_DEFAULTS.max_diff_files,
  budgets: {},
  floors: [],
});

/** The checked config layers. Built once at load by `settingsLayers`; core reads them only through settingsFor. */
export interface SettingsLayers {
  /** `defaults` merged with the same keys at top level (setting both is a startup error). */
  defaults: Partial<ProjectSettings>;
  /**
   * Project to its overrides. Keyed by "owner/name" as factory.config.json writes it until startup resolves
   * the repo; the composition root then re-keys it to the project key, as in WorkItem.project (design 2026-11-01).
   */
  projects: Readonly<Record<string, Partial<ProjectSettings>>>;
}

/** The learned layer (src/core/learned-settings.ts), written by the daily improve run. A learned value looser than the project override, else the global value, is ignored. */
export interface LearnedSettingsSource {
  get<K extends ProjectSettingKey>(project: string, key: K): ProjectSettings[K] | undefined;
  /** Why a learned value is there, for the Settings page: the failed runs it was learned from and when it was set. Absent: the source keeps none (the gates need only `get`). */
  record?(project: string, key: ProjectSettingKey): { evidence_run_ids: RunId[]; set_at: Timestamp } | undefined;
}

export type EffectiveSetting<K extends ProjectSettingKey> = { value: ProjectSettings[K]; layer: SettingLayer };

export type EffectiveSettings = { [K in ProjectSettingKey]: EffectiveSetting<K> };

/** The global value of each key: `defaults`, else the built-in default. What a project must not loosen. */
export function globalSettings(layers: SettingsLayers): EffectiveSettings {
  const out = {} as Record<ProjectSettingKey, EffectiveSetting<ProjectSettingKey>>;
  for (const k of PROJECT_SETTING_KEYS) {
    const v = layers.defaults[k];
    out[k] = v === undefined ? { value: BUILT_IN_SETTINGS[k], layer: "built-in" } : { value: v, layer: "defaults" };
  }
  return out as EffectiveSettings;
}

/** Each per-project key's effective value for `project`, and the layer it came from. */
export function settingsFor(project: string, layers: SettingsLayers, learned?: LearnedSettingsSource): EffectiveSettings {
  const global = globalSettings(layers);
  const own = Object.hasOwn(layers.projects, project) ? layers.projects[project]! : {};
  const out = {} as Record<ProjectSettingKey, EffectiveSetting<ProjectSettingKey>>;
  for (const k of PROJECT_SETTING_KEYS) {
    const l = learned?.get(project, k);
    if (l !== undefined && loosening(k, l, own[k] ?? global[k].value) === null) out[k] = { value: l, layer: "learned" };
    else if (own[k] !== undefined) out[k] = { value: own[k], layer: "project" };
    else out[k] = global[k];
  }
  return out as EffectiveSettings;
}

/** settingsFor without the layers: the values core code acts on. */
export function settingValues(project: string, layers: SettingsLayers, learned?: LearnedSettingsSource): ProjectSettings {
  const s = settingsFor(project, layers, learned);
  return {
    max_attempts: s.max_attempts.value,
    max_diff_lines: s.max_diff_lines.value,
    max_diff_files: s.max_diff_files.value,
    budgets: s.budgets.value,
    floors: s.floors.value,
  };
}
