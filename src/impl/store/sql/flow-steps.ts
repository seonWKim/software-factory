// Flow steps (design 08-activity), kept out of sql-factory-store.ts so that file stays within its line budget: one
// controller_flow_steps row per page step a paired source posted on an opted-in host. An add stores each step once
// (the unique key on source, at, step_order); the retention pass deletes old ones with the activity events, in
// bounded batches keyed by `at`.

import type { Timestamp } from "../../../shared/types.js";
import type { FlowAction, FlowStep, NewFlowStep } from "../../../interfaces/factory-store.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { placeholders, prune } from "./retention.js";
import { insertOnce } from "./store-steps.js";

const TABLE = "controller_flow_steps";
const COLUMNS = "source, url, at, action, role, name, step_order, recorded_at";

/** Stores each step not stored yet, in one transaction; returns how many it stored. */
export function addFlowSteps(db: SqlDriver, now: Timestamp, steps: readonly NewFlowStep[]): Promise<number> {
  if (steps.length === 0) return Promise.resolve(0);
  return db.transaction(async (tx) => {
    let stored = 0;
    for (const s of steps) {
      const values = [s.source, s.url, s.at, s.action, s.role, s.name, s.order, now];
      if (await insertOnce(db, tx, `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (${placeholders(values.length)})`, values)) stored++;
    }
    return stored;
  });
}

/** The newest `limit` steps, newest first (by `at`, then by order on the page, then by insertion). */
export async function listFlowSteps(db: SqlDriver, limit: number): Promise<FlowStep[]> {
  const rows = await db.all(`SELECT * FROM ${TABLE} ORDER BY at DESC, step_order DESC, seq DESC LIMIT ?`, [Math.max(0, Math.floor(limit))]);
  return rows.map(rowToStep);
}

/** One retention batch: at most `limit` steps that happened before `before`. */
export async function pruneFlowSteps(tx: SqlExecutor, before: Timestamp, limit: number): Promise<Record<string, number>> {
  return { [TABLE]: await prune(tx, TABLE, ["seq"], "at < ?", [before], limit) };
}

function rowToStep(r: Row): FlowStep {
  return {
    seq: Number(r.seq), source: String(r.source), url: String(r.url), at: String(r.at) as Timestamp, action: String(r.action) as FlowAction,
    role: String(r.role), name: String(r.name), order: Number(r.step_order), recorded_at: String(r.recorded_at) as Timestamp,
  };
}
