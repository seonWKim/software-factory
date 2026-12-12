// Host memory samples (docs/plugins/host-metrics.md): one `controller_host_samples` row per 10-minute slot. SqlFactoryStore
// delegates to these with one line, apart from sql-factory-store.ts so that file stays within its line budget.

import type { HostProcess, HostSample, StoredHostSample } from "../../../interfaces/host-metrics.js";
import { hostSampleSlot } from "../../../shared/host-sample-slot.js";
import type { Timestamp } from "../../../shared/types.js";
import type { SqlDriver } from "../../../state/index.js";
import { insertOnce } from "./store-steps.js";

/** Writes `s` into the slot of `now` unless that slot has one; true when this call wrote it. */
export function writeHostSample(db: SqlDriver, s: HostSample, now: Timestamp): Promise<boolean> {
  return db.transaction((tx) => insertOnce(db, tx,
    `INSERT INTO controller_host_samples (slot_at, sampled_at, swap_used_mb, swap_total_mb, free_memory_percent, processes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [hostSampleSlot(Date.parse(now)), now, s.swap_used_mb, s.swap_total_mb, s.free_memory_percent, JSON.stringify(s.processes)]));
}

/** Deletes the samples whose slot started more than `older_than_ms` before `now`; returns how many. */
export function pruneHostSamples(db: SqlDriver, older_than_ms: number, now: Timestamp): Promise<number> {
  return db.run("DELETE FROM controller_host_samples WHERE slot_at < ?", [new Date(Date.parse(now) - older_than_ms).toISOString()]);
}

/** The samples whose slot started less than `within_ms` before `now`, newest first. */
export async function listHostSamples(db: SqlDriver, within_ms: number, now: Timestamp): Promise<StoredHostSample[]> {
  const rows = await db.all("SELECT * FROM controller_host_samples WHERE slot_at > ? ORDER BY slot_at DESC", [new Date(Date.parse(now) - within_ms).toISOString()]);
  return rows.map((r) => ({
    slot_at: String(r.slot_at), sampled_at: String(r.sampled_at), swap_used_mb: Number(r.swap_used_mb), swap_total_mb: Number(r.swap_total_mb),
    free_memory_percent: Number(r.free_memory_percent), processes: JSON.parse(String(r.processes)) as HostProcess[],
  }));
}
