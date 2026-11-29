// The one writer of `<state_dir>/supervisor.json`, used by both updaters (git-worktree and none), so the
// status page and `npm run migrate` read one format; and the one reader of `supervisor-request.json`.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "./core/log.js";
import type { SupervisorRequest, SupervisorStatus } from "./interfaces/updater.js";

/**
 * Writes the status file atomically: a temp file, then rename. Creates its folder first, so a first start (no state
 * folder yet) writes it. A failure is logged, never thrown: false, so the caller can try again.
 */
export async function tryWriteSupervisorStatus(file: string, status: SupervisorStatus, log: Logger): Promise<boolean> {
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, `${JSON.stringify(status)}\n`);
    await rename(`${file}.tmp`, file);
    return true;
  } catch (err) {
    log.warn("could not write the supervisor status", { error: err instanceof Error ? err.message.slice(0, 200) : "unknown" });
    return false;
  }
}

/** tryWriteSupervisorStatus for a caller that writes the next status anyway (git-worktree reports on each change). */
export async function writeSupervisorStatus(file: string, status: SupervisorStatus, log: Logger): Promise<void> {
  await tryWriteSupervisorStatus(file, status, log);
}

/**
 * Reads and removes the request `npm run migrate` or the dashboard filed (`supervisor-request.json`). Null when there is
 * none; an unreadable file is removed and read as `{}` (no action), so it is ignored once, never read again.
 */
export async function takeSupervisorRequest(file: string): Promise<Partial<SupervisorRequest> | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  await rm(file, { force: true });
  try {
    return JSON.parse(text) as Partial<SupervisorRequest>;
  } catch {
    return {};
  }
}
