// The git-worktree updater's side of supervisor-status.js: it writes the status file and reads the request file.
// The caller passes the time in; this file reads no clock.

import type { Logger } from "../../shared/log.js";
import { takeSupervisorRequest, writeSupervisorStatus } from "../../supervisor-status.js";
import { type ChildRestart, RESTART_HISTORY, type RoleStates, type SupervisorRequest, type SupervisorStatus } from "../../shared/updater.js";
import type { CodeOrigin } from "./code-origin.js";

/** What the updater knows when it reports: the status file's facts that come from its children. */
export interface StatusFacts {
  /** ISO time of the report (the updater's Clock). */
  now: string;
  rev: string | null;
  previousRev: string | null;
  childPid: number | null;
  drainingPids: number[];
  /** The pending migration's steps, or null when none. */
  pending: string[] | null;
  /** The claiming child's loop states as it last reported them, or null before its first report. */
  roles: RoleStates | null;
}

export class SupervisorIo {
  /** The last unexpected child exits, oldest first, for the status file (RESTART_HISTORY at most). */
  private restarts: ChildRestart[] = [];
  /** The last status written: a repeat of the same state keeps its `since`. */
  private lastStatus: SupervisorStatus | null = null;
  /** The crash loop in progress: its error and when it began. */
  private crash: { error: string | null; since: string } | null = null;
  /** The status write in progress. */
  private reporting: Promise<void> = Promise.resolve();

  constructor(
    private readonly o: { statusFile?: string; requestFile?: string; log: Logger },
    private readonly origin: CodeOrigin,
  ) {}

  /** Reads and removes `npm run migrate`'s or the dashboard's request, if any: its action. */
  async takeRequest(): Promise<Partial<SupervisorRequest>["action"]> {
    return this.o.requestFile ? (await takeSupervisorRequest(this.o.requestFile))?.action : undefined;
  }

  /** Records an unexpected child exit for the status file. */
  restarted(at: string, reason: string): void {
    this.restarts = [...this.restarts, { at, reason }].slice(-RESTART_HISTORY);
  }

  /** Writes the status file (atomically: a temp file, then rename). A failure is logged, never thrown. */
  async report(state: SupervisorStatus["state"], target: string | null, error: string | null, f: StatusFacts): Promise<void> {
    const file = this.o.statusFile;
    if (!file) return;
    const last = this.lastStatus;
    const { now } = f;
    // A crash loop (crash, restart, the same crash) keeps the first crash's time; any other state ends it.
    if (state === "crashed") this.crash = this.crash?.error === error ? this.crash : { error, since: now };
    else if (state !== "running") this.crash = null;
    const status: SupervisorStatus = {
      state,
      rev: f.rev, previous_rev: f.previousRev, // a crash restart of `rev` replaces nothing: previous_rev stays
      target_rev: target,
      child_pid: state === "stopped" || state === "crashed" ? null : f.childPid,
      draining_pids: state === "stopped" ? [] : f.drainingPids,
      since: state === "crashed" ? this.crash!.since : last && last.state === state ? last.since : now,
      error,
      ...(state.startsWith("migration_") && f.pending ? { pending: f.pending } : {}),
      supervisor_pid: process.pid,
      restarts: this.restarts,
      ...(this.origin.reportsBehind ? { behind: await this.origin.behind(f.rev) } : {}),
      ...(f.roles && f.childPid !== null && state !== "stopped" && state !== "crashed" ? { roles: f.roles } : {}),
    };
    this.lastStatus = status;
    // One write at a time: a child's exit can report while a poll does.
    const write = () => writeSupervisorStatus(file, status, this.o.log);
    this.reporting = this.reporting.then(write, write);
    await this.reporting;
  }

  /** The claiming child reported its loop states: the last status written again with them (a state change writes them anyway). */
  async rolesChanged(again: (state: SupervisorStatus["state"], target: string | null, error: string | null) => Promise<void>): Promise<void> {
    const last = this.lastStatus;
    if (last) await again(last.state, last.target_rev, last.error ?? null);
  }

  /** A fetch moved origin with no state change: the status file still gets the new `behind` (a separate clone only). */
  async refreshBehind(rev: string | null, again: (state: SupervisorStatus["state"], target: string | null, error: string | null) => Promise<void>): Promise<void> {
    const last = this.lastStatus;
    if (!last || !("behind" in last)) return;
    if ((await this.origin.behind(rev)) !== last.behind) await again(last.state, last.target_rev, last.error ?? null);
  }
}
