// Design 08-contexts: the owner's runtime list of context folders, the same `{ name, path, enabled }` entries as the
// file key `contexts`. Owner only (OWNER_KEYS). Null (the default): no override, the file's checked list applies; a
// list replaces it from the next chat turn. contexts.set (src/api/capabilities/contexts.ts) checks every entry with the
// load rules before it writes and stores each one's real path; this parse checks only the shape.

import { defineSetting } from "../../shared/setting.js";

/** One stored context: its name, its checked real path and whether it is on (contexts_enabled may still switch it). */
export interface ContextSetting { name: string; path: string; enabled: boolean }

const SHAPE = "contexts must be a list of { name, path, enabled } with distinct names, or null for the file's list";

/** The stored `contexts` value: null, or entries with a non-empty name (given once), a non-empty path and a boolean `enabled` (default true). */
export function parseContextsSetting(value: unknown): ContextSetting[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error(SHAPE);
  const names = new Set<string>();
  return value.map((e: unknown) => {
    const r = typeof e === "object" && e !== null && !Array.isArray(e) ? (e as Record<string, unknown>) : null;
    const name = typeof r?.name === "string" ? r.name.trim() : "";
    if (r === null || name === "" || names.has(name) || typeof r.path !== "string" || r.path === "") throw new Error(SHAPE);
    if (r.enabled !== undefined && typeof r.enabled !== "boolean") throw new Error(SHAPE);
    names.add(name);
    return { name, path: r.path, enabled: r.enabled !== false };
  });
}

export default defineSetting<ContextSetting[] | null>({
  key: "contexts",
  owner: "controller",
  type: "list",
  default: null,
  description: "The context folders the chat reads, set by the owner; none set: the config file's list applies.",
  applies: "the next chat turn",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
