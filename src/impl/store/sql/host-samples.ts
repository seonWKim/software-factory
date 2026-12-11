// Host memory samples (docs/plugins/host-metrics.md): one `controller_host_samples` row per 10-minute slot. A layer
// of the store's class chain, apart from sql-factory-store.ts so that file stays within its line budget.

import type { HostSample, HostSampleStore } from "../../../interfaces/host-metrics.js";
import type { Timestamp } from "../../../shared/types.js";
import type { SqlDriver } from "../../../state/index.js";
import { SqlRoutineStore } from "./routines.js";
import { insertOnce } from "./store-steps.js";

/** The slot a sample belongs to: one per 10 minutes. */
const SLOT_MS = 10 * 60_000;

/** The start of the slot `ms` falls in. */
function slotOf(ms: number): Timestamp {
  return new Date(ms - (ms % SLOT_MS)).toISOString() as Timestamp;
}

export class SqlHostSampleStore extends SqlRoutineStore implements HostSampleStore {
  constructor(db: SqlDriver, private readonly sampleStamp: () => Timestamp) {
    super(db, sampleStamp);
  }

  async writeHostSample(s: HostSample): Promise<boolean> {
    const now = this.sampleStamp();
    return this.db.transaction((tx) => insertOnce(this.db, tx,
      `INSERT INTO controller_host_samples (slot_at, sampled_at, swap_used_bytes, swap_total_bytes, free_memory_percent, top_processes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [slotOf(Date.parse(now)), now, s.swap_used_bytes, s.swap_total_bytes, s.free_memory_percent, JSON.stringify(s.top_processes)]));
  }

  async pruneHostSamples(older_than_ms: number): Promise<number> {
    const before = new Date(Date.parse(this.sampleStamp()) - older_than_ms).toISOString();
    return this.db.run("DELETE FROM controller_host_samples WHERE slot_at < ?", [before]);
  }
}
