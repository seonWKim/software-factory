// Helpers several commands share.

import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { Loaded } from "./command.js";
import { cliUserConfig } from "../shared/cli-user-config.js";
import { type CliEnvironment, type CliIdentity, cliIdentity } from "../shared/cli-identity.js";

/** Aborts on SIGINT or SIGTERM. */
export function stopOnSignals(): AbortSignal {
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
  return stop.signal;
}

/**
 * Whether the CLI runs in an agent session (design 10-event-outbound, Rule of Two): `SF_AGENT_SESSION` set (the factory's
 * own marker), `CLAUDECODE=1` (Claude Code sets it in every agent shell) or `CODEX_SANDBOX` set (Codex). Self-reported:
 * the factory reads it, it cannot prove it.
 */
export function agentSession(env: Readonly<Record<string, string | undefined>>): boolean {
  const set = (k: string) => (env[k] ?? "").trim() !== "";
  return set("SF_AGENT_SESSION") || env.CLAUDECODE?.trim() === "1" || set("CODEX_SANDBOX");
}

/** The write origin every command row of this CLI stores: `agent` in an agent session, else the owner's `human_command`. */
export function cliWriteOrigin(env: Readonly<Record<string, string | undefined>>): "agent" | "human_command" {
  return agentSession(env) ? "agent" : "human_command";
}

/** What the environment says about the operator (issue #318): git's user.email in the repo, then the OS user. */
export async function cliEnvironment(root: string): Promise<CliEnvironment> {
  let osUser: string | null = null;
  try {
    osUser = userInfo().username || null;
  } catch {
    osUser = process.env.USER || process.env.USERNAME || null;
  }
  return { gitEmail: await gitConfig(root, "user.email"), osUser };
}

/**
 * The identity every CLI command acts as (issue #318), its one way to it: `cli_user` from the config file, else
 * local:<git user.email>, else local:<OS user>, else local:anonymous, from what `env` reads. Throws on a `cli_user` that is no user ID.
 */
export async function loadedIdentity(loaded: Loaded, env: (root: string) => Promise<CliEnvironment> = cliEnvironment): Promise<CliIdentity> {
  return cliIdentity(cliUserConfig(loaded.file), await env(loaded.root));
}

/** git's user.name in the repo: a display name, only the default of setup's name question, never an ID. */
export function gitUserName(root: string): Promise<string | null> {
  return gitConfig(root, "user.name");
}

/** The origin remote's URL in the repo, or null: the default of setup's repository question. */
export function gitOriginUrl(root: string): Promise<string | null> {
  return gitConfig(root, "remote.origin.url");
}

async function gitConfig(root: string, key: string): Promise<string | null> {
  try {
    const r = await promisify(execFile)("git", ["config", key], { cwd: root, timeout: 5000 });
    return r.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Writes the new text atomically and loads it; on a config the loader refuses, puts the old text back and returns why. */
export async function writeConfigFile(load: () => Promise<Loaded>, file: string, before: string, after: string): Promise<Loaded | string> {
  const save = async (t: string) => {
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, t);
    await rename(tmp, file);
  };
  await save(after);
  try {
    return await load();
  } catch (err) {
    await save(before);
    return err instanceof Error ? err.message : String(err);
  }
}
