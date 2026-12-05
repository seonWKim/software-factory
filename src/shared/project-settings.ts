// Project settings' keys and shapes, and which change loosens a floor (src/core/settings.ts reads and writes them).

import type { Budgets } from "./budget.js";
import type { Floor } from "./policy.js";
import type { Tier } from "./types.js";

/** The only keys a project may set. Everything else in a project block is an unknown key. */
export const PROJECT_SETTING_KEYS = ["max_attempts", "max_diff_lines", "max_diff_files", "budgets", "floors"] as const;

export type ProjectSettingKey = (typeof PROJECT_SETTING_KEYS)[number];

export interface ProjectSettings {
  /** Task failures of one step before it blocks on a human. */
  max_attempts: number;
  /** Pre-push size gate: added plus deleted lines over the whole branch diff. */
  max_diff_lines: number;
  /** Pre-push size gate: changed files over the whole branch diff. */
  max_diff_files: number;
  /** Token budget per tier (design §6). A tier with no entry has no limit. */
  budgets: Budgets;
  /** Human floor directories (design §3). */
  floors: Floor[];
}

/**
 * Why `value` would loosen the gate `key` past `global`, or null when it is equal or tighter. Numbers: not
 * above. Budgets: every global tier kept, none above. Floors: every global prefix kept, none at a lower tier.
 */
export function loosening<K extends ProjectSettingKey>(key: K, value: ProjectSettings[K], global: ProjectSettings[K]): string | null {
  if (key === "budgets") {
    const v = value as Budgets;
    const g = global as Budgets;
    for (const [t, limit] of Object.entries(g) as [string, number][]) {
      const own = v[Number(t) as Tier];
      if (own === undefined) return `removes the global budget for tier ${t} (${limit})`;
      if (own > limit) return `raises the budget for tier ${t} to ${own}, above the global value ${limit}`;
    }
    return null;
  }
  if (key === "floors") {
    const v = value as Floor[];
    for (const f of global as Floor[]) {
      const tiers = v.filter((o) => o.prefix === f.prefix).map((o) => o.tier);
      if (tiers.length === 0) return `removes the global floor "${f.prefix}" (tier ${f.tier})`;
      const top = Math.max(...tiers);
      if (top < f.tier) return `lowers the floor "${f.prefix}" to tier ${top}, below the global tier ${f.tier}`;
    }
    return null;
  }
  const v = value as number;
  const g = global as number;
  return v > g ? `is ${v}, above the global value ${g}` : null;
}
