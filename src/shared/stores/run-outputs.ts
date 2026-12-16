// Store contract types for run outputs, kept in shared/ so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { RunId, Timestamp } from "../types.js";

/** A running run's last model output time, written by the worker that holds its lease and read by the controller. */
export interface RunOutputStore {
  /** Stores now as the run's last model output time while it is `running` with `token`; false otherwise. Never the heartbeat's. */
  recordRunOutput(runId: RunId, token: number): Promise<boolean>;
  /**
   * Stores now as the run's last progress time while it is `running` with `token`, and `tool` as its last tool when
   * given (a null keeps the stored one); false otherwise. Written on model output, a tool call start and a folder change.
   */
  recordRunProgress(runId: RunId, token: number, tool: string | null): Promise<boolean>;
  /** The latest last model output time of any `running` run, or null when none got output. */
  latestRunningOutput(): Promise<Timestamp | null>;
}
