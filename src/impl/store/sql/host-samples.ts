// Host memory samples (docs/plugins/host-metrics.md): one `controller_host_samples` row per 10-minute slot. SqlFactoryStore
// delegates to these with one line, apart from sql-factory-store.ts so that file stays within its line budget.

import type { HostSample } from "../../../interfaces/host-metrics.js";
import type { Timestamp } from "../../../shared/types.js";
import type { SqlDriver } from "../../../state/index.js";
import { insertOnce } from "./store-steps.js";

/** The slot a sample belongs to: one per 10 minutes. */
const SLOT_MS = 10 * 60_000;

/** The start of the slot `ms` falls in. */
function slotOf(ms: number): Timestamp {
  return new Date(ms - (ms % SLOT_MS)).toISOString() as Timestamp;
}

/** Writes `s` into the slot of `now` unless that slot has one; true when this call wrote it. */
export function writeHostSample(db: SqlDriver, s: HostSample, now: Timestamp): Promise<boolean> {
  return db.transaction((tx) => insertOnce(db, tx,
    `INSERT INTO controller_host_samples (slot_at, sampled_at, swap_used_mb, swap_total_mb, free_memory_percent, processes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [slotOf(Date.parse(now)), now, s.swap_used_mb, s.swap_total_mb, s.free_memory_percent, JSON.stringify(s.processes)]));
}

/** Deletes the samples whose slot started more than `older_than_ms` before `now`; returns how many. */
export function pruneHostSamples(db: SqlDriver, older_than_ms: number, now: Timestamp): Promise<number> {
  return db.run("DELETE FROM controller_host_samples WHERE slot_at < ?", [new Date(Date.parse(now) - older_than_ms).toISOString()]);
}
