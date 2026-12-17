// A running run's last model output time (design 05-run-failures): `worker_runs.last_output_at`, written by the worker
// that holds the run's lease, read by the controller's stall step. SqlFactoryStore extends this class, so these
// methods add no line to that file's budget.

import type { RunOutputStore, RunningProgress } from "../../../shared/stores/run-outputs.js";
import type { RunId, RunKind, Timestamp, WorkItemId } from "../../../shared/types.js";
import type { SqlDriver } from "../../../state/index.js";
import { SqlReservationStore } from "./reservations.js";
import { SQL_DRIVER } from "./store-sql.js";

/** RunOutputStore over a SqlDriver; `outputStamp` is the store's injected Clock's time. */
export class SqlRunOutputStore extends SqlReservationStore implements RunOutputStore {
  /** The driver, for storeSql (store-sql.ts) without importing the SQL store class. */
  get [SQL_DRIVER](): SqlDriver {
    return this.db;
  }

  constructor(db: SqlDriver, private readonly outputStamp: () => Timestamp) {
    super(db, outputStamp);
  }

  /** Conditional on the run still `running` with this lease token, so a lost lease writes nothing. */
  async recordRunOutput(runId: RunId, token: number): Promise<boolean> {
    const n = await this.db.run("UPDATE worker_runs SET last_output_at = ? WHERE id = ? AND status = 'running' AND lease_token = ?", [this.outputStamp(), runId, token]);
    return n === 1;
  }

  /** Conditional as recordRunOutput; a null tool keeps the stored last tool. */
  async recordRunProgress(runId: RunId, token: number, tool: string | null): Promise<boolean> {
    const n = await this.db.run(
      "UPDATE worker_runs SET last_progress_at = ?, last_tool = COALESCE(?, last_tool) WHERE id = ? AND status = 'running' AND lease_token = ?",
      [this.outputStamp(), tool, runId, token],
    );
    return n === 1;
  }

  async latestRunningOutput(): Promise<Timestamp | null> {
    const [row] = await this.db.all("SELECT MAX(last_output_at) AS at FROM worker_runs WHERE status = 'running'");
    return (row?.at as Timestamp | null | undefined) ?? null;
  }

  async listRunningProgress(): Promise<RunningProgress[]> {
    const rows = await this.db.all("SELECT id, work_item_id, kind, started_at, last_progress_at, last_tool FROM worker_runs WHERE status = 'running' ORDER BY started_at, id");
    return rows.map((r) => ({
      run_id: r.id as RunId, work_item_id: r.work_item_id as WorkItemId, kind: r.kind as RunKind,
      started_at: (r.started_at as Timestamp | null) ?? null, last_progress_at: (r.last_progress_at as Timestamp | null) ?? null, last_tool: (r.last_tool as string | null) ?? null,
    }));
  }
}
