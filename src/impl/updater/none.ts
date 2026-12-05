import type { Logger } from "../../core/log.js";
import type { Clock } from "../../interfaces/clock.js";
import type { CommandRunner, RoleStates, SupervisorStatus, Updater } from "../../shared/updater.js";
import { tryWriteSupervisorStatus } from "../../supervisor-status.js";

export interface NoneUpdaterOptions {
  /** The checkout `dev` runs from: `rev` is its HEAD. */
  repoPath: string;
  run: CommandRunner;
  env: Readonly<Record<string, string>>;
  clock: Clock;
  log: Logger;
  /** Where to write the SupervisorStatus for the status page. */
  statusFile: string;
}

/**
 * `dev` runs in place from the checkout it was started in. Launches nothing; writes the status file so the
 * page shows this process as the running factory: `running` at start (child_pid is this process), `stopped` at
 * shutdown, with the outbound loop's state as its role field once the run reports it. A failed write is tried again on each poll() until it lands, so the page never reads a running factory
 * as stopped for long. No `supervisor_pid`: `npm run migrate` does not ask an in-place factory to drain.
 */
export class NoneUpdater implements Updater {
  readonly mode = "in-place" as const;
  private rev: string | null = null;
  private since = "";
  /** The outbound loop's state as the in-place run last reported it. */
  private roleStates: RoleStates | null = null;
  /** The status a failed write left unwritten; poll() writes it again. */
  private unwritten: SupervisorStatus | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly o: NoneUpdaterOptions) {}

  async start(): Promise<void> {
    this.rev = await this.head();
    await this.report("running");
  }
  async check(): Promise<string | null> {
    return null;
  }
  async poll(): Promise<void> {
    if (this.unwritten) await this.write(this.unwritten);
  }
  childPid(): number | null {
    return null;
  }
  async shutdown(): Promise<void> {
    await this.report("stopped");
  }
  /** The run's outbound loop changed state: the `running` status again, its `since` kept, with the new role field. */
  async roles(roles: RoleStates): Promise<void> {
    this.roleStates = roles;
    await this.report("running", this.since);
  }

  /** One `git rev-parse HEAD`; null when it fails. */
  private async head(): Promise<string | null> {
    try {
      const r = await this.o.run(["git", "rev-parse", "HEAD"], { cwd: this.o.repoPath, env: this.o.env });
      return r.exit_code === 0 ? r.stdout.trim() || null : null;
    } catch {
      return null;
    }
  }

  private report(state: "running" | "stopped", since = this.o.clock.now().toISOString()): Promise<void> {
    this.since = since;
    const status: SupervisorStatus = {
      state,
      rev: this.rev,
      target_rev: null,
      child_pid: state === "running" ? process.pid : null,
      draining_pids: [],
      since,
      error: null,
      ...(state === "running" && this.roleStates ? { roles: this.roleStates } : {}),
    };
    return this.write(status);
  }

  /** One write at a time (they share the temp file): an outbound report can come while another write runs. */
  private write(status: SupervisorStatus): Promise<void> {
    const write = async () => void (this.unwritten = (await tryWriteSupervisorStatus(this.o.statusFile, status, this.o.log)) ? null : status);
    return (this.writing = this.writing.then(write));
  }
}
