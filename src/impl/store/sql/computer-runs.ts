// The one computer run slot (design 05-computer-use): the store methods of ComputerRunStore over
// controller_computer_runs, kept out of sql-factory-store.ts so that file stays within its line budget. One row, slot
// `desktop`: a claim is a conditional update that takes it only once its lease has expired, or the insert of the first
// row; the lease is the store's Clock time. Safe to run twice: a second claim while the lease is live writes nothing.

import type { ComputerRunStore } from "../../../interfaces/factory-store.js";
import type { SqlDriver } from "../../../state/index.js";
import { type StoreTime, insertOnce } from "./store-steps.js";

const TABLE = "controller_computer_runs";
/** The one desktop the factory acts on. */
const SLOT = "desktop";

/** Takes the slot for `run_id` while it is free or its lease has expired; false while another run's lease is live. */
export function claimComputerRun(db: SqlDriver, time: StoreTime, c: Parameters<ComputerRunStore["claimComputerRun"]>[0]): Promise<boolean> {
  const now = time.now(), expires = time.after(c.lease_ms);
  return db.transaction(async (tx) => {
    const taken = await tx.run(`UPDATE ${TABLE} SET run_id = ?, claimed_at = ?, expires_at = ? WHERE slot = ? AND expires_at <= ?`, [c.run_id, now, expires, SLOT, now]);
    if (taken > 0) return true;
    return insertOnce(db, tx, `INSERT INTO ${TABLE} (slot, run_id, claimed_at, expires_at) VALUES (?, ?, ?, ?)`, [SLOT, c.run_id, now, expires]);
  });
}

/** Frees the slot when `run_id` holds it (its lease ends now); false when it holds none. */
export async function releaseComputerRun(db: SqlDriver, time: StoreTime, run_id: string): Promise<boolean> {
  return (await db.run(`UPDATE ${TABLE} SET expires_at = ? WHERE slot = ? AND run_id = ? AND expires_at > ?`, [time.now(), SLOT, run_id, time.now()])) > 0;
}
