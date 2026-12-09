// The runs and state changes of many items in one read per IN_CHUNK ids (design 06-efficiency): reads that would
// otherwise be one per item, for figures over a long period.

import type { Run, StateChange, WorkItemId } from "../../../shared/types.js";
import type { SqlDriver } from "../../../state/index.js";
import { inChunks, placeholders } from "./retention.js";
import { rowToRun, rowToStateChange } from "./rows.js";

/** The runs of every item in `ids`, by item, then as listRuns orders them. */
export async function listRunsOfItems(db: SqlDriver, ids: readonly WorkItemId[]): Promise<Run[]> {
  const { seq } = db.dialect;
  const rows = await inChunks([...ids].sort(), (part) => db.all(`SELECT * FROM worker_runs WHERE work_item_id IN (${placeholders(part.length)}) ORDER BY work_item_id, created_at, ${seq}`, [...part]));
  return rows.map(rowToRun);
}

/** The state changes of every item in `ids`, by item, then version. */
export async function listStateChangesOfItems(db: SqlDriver, ids: readonly WorkItemId[]): Promise<StateChange[]> {
  const rows = await inChunks([...ids].sort(), (part) => db.all(`SELECT * FROM controller_state_changes WHERE work_item_id IN (${placeholders(part.length)}) ORDER BY work_item_id, version`, [...part]));
  return rows.map(rowToStateChange);
}
