// The `cli_user` config value: the local CLI's own user ID, when set (src/core/config.ts loads it).

import type { UserId } from "./types.js";

/**
 * `cli_user` from the top level of factory.config.json (issue #200): the factory user ID the local CLI
 * commands (`factory task …`, `factory approve …`) act as, e.g. `local:<name>`. Never a display name. Absent:
 * null, and every such command fails with an error. A value that is not `<provider>:<id>` throws.
 */
export function cliUserConfig(raw: unknown): UserId | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = (raw as Record<string, unknown>).cli_user;
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !/^[a-z]+:\S+$/.test(v)) {
    throw new Error(`cli_user must be a factory user ID (<provider>:<id>, e.g. local:<name>), got ${JSON.stringify(v) ?? String(v)}`);
  }
  return v as UserId;
}
