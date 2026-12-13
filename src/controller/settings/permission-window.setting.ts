// Design 08-permissions (2026-12-13, RFC 0028 P7): a timed permission window, "Keep going for an hour". One stored value
// in the store (so every worker sees it): the window's `id`, its `mode` and its `ends_at`. The permission gate reads the
// mode as `full` until `ends_at`, then the stored `permission_mode` again, but only for the chat's own writes (the only
// callers that pass `now`): a run agent's write, a typed command and a CLI row keep the stored mode. The auto-window
// unit posts one report when the window has ended and clears it. Owner only (OWNER_KEYS).

import { defineSetting } from "../../shared/setting.js";
import type { PermissionWindow } from "../../shared/settings-keys.js";
import { PERMISSION_MODES } from "../../shared/stores/permission-mode.js";

const SHAPE = `permission_window must be null, or {"id": text, "mode": ${PERMISSION_MODES.join("|")}, "ends_at": an ISO time}`;

/** The stored value: null (no window), or an object with exactly id, mode and ends_at; anything else throws. */
export function parsePermissionWindow(value: unknown): PermissionWindow | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(SHAPE);
  const { id, mode, ends_at, ...rest } = value as Record<string, unknown>;
  const ok = Object.keys(rest).length === 0 && typeof id === "string" && id !== "" && (PERMISSION_MODES as readonly unknown[]).includes(mode)
    && typeof ends_at === "string" && !Number.isNaN(Date.parse(ends_at));
  if (!ok) throw new Error(SHAPE);
  return { id, mode, ends_at } as PermissionWindow;
}

/** The window as stored JSON text reads, or null for none or a bad value (a bad stored value is no window). */
export function windowOfJson(json: string | undefined): PermissionWindow | null {
  try {
    return json === undefined ? null : parsePermissionWindow(JSON.parse(json));
  } catch {
    return null;
  }
}

export default defineSetting<PermissionWindow | null>({
  key: "permission_window",
  owner: "controller",
  type: "object",
  default: null,
  description: "For the chat only: a timed mode (full for an hour) that ends by itself; then permission_mode.",
  applies: "the next command the permission gate checks",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
