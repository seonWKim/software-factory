// Who a local CLI command is from (design 08-permissions): cli_user, then git user.email, then the OS user, then anonymous.

import type { UserId } from "./types.js";

/** Where the CLI identity came from. */
export type CliIdentitySource = "cli_user" | "git user.email" | "OS user" | "anonymous" | "linked chat account";

export interface CliIdentity {
  /** The factory user ID every CLI command acts as: `cli_user`, or `local:<value>`. */
  user: UserId;
  from: CliIdentitySource;
}

/** What the environment says about the operator; each null when unavailable. Read by main.ts, never here. */
export interface CliEnvironment {
  gitEmail: string | null;
  osUser: string | null;
}

/** The identity used when nothing in the environment names the operator. */
export const ANONYMOUS = "anonymous";

/**
 * The CLI identity (issue #318): `cli_user` from factory.config.json when set; else `local:<git user.email>`;
 * else `local:<OS user name>`; else `local:anonymous`. Keys only (an email or a login name), never a display
 * name such as git's `user.name`. A value with whitespace is skipped.
 */
export function cliIdentity(cliUser: UserId | null, env: CliEnvironment): CliIdentity {
  if (cliUser !== null) return { user: cliUser, from: "cli_user" };
  const ok = (v: string | null): v is string => v !== null && /^\S+$/.test(v.trim());
  if (ok(env.gitEmail)) return { user: `local:${env.gitEmail.trim().toLowerCase()}` as UserId, from: "git user.email" };
  if (ok(env.osUser)) return { user: `local:${env.osUser.trim()}` as UserId, from: "OS user" };
  return { user: `local:${ANONYMOUS}` as UserId, from: "anonymous" };
}

export const CLI_KEY_PREFIX = "cli:";

/** Whether a command inbox key (or the comment id of its event) is a CLI command's: `cli:<random id>`. */
export function isCliCommandKey(key: string): boolean {
  return key.startsWith(CLI_KEY_PREFIX);
}
