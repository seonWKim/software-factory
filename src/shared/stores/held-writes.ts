// Store contract types split out of src/core/authorize.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, UserId } from "../types.js";
import type { PermissionMode } from "./permission-mode.js";

/** An agent write the gate held (controller_held_writes, pending until the owner confirms `id`) or ran (a handled inbound_commands row); `mode` is the mode it ran under. */
export interface NewHeldWrite { key: string; command: string; args: readonly string[]; actor: UserId; mode: PermissionMode }

/** `write_origin` is `agent` on every held write; null on a row held before it was stored. */
export interface HeldWrite extends Omit<NewHeldWrite, "args"> { id: string; args: string[]; write_origin: "agent" | null; status: string; created_at: Timestamp }

/**
 * The gate's rows (part of FactoryStore): a hold of a key already pending writes nothing and gives the pending row (`created` false);
 * a list reads the newest first. `recordAgentWrite` stores a run agent write once per key as a handled command row the inbox skips;
 * `refuseCommand` marks a pending command row handled with its refusal (false when it was handled already);
 * `commandRefusal` reads the refusal of the command stored under `key` (null: none, or no such command).
 */
export interface HeldWriteStore {
  holdWrite(w: NewHeldWrite): Promise<{ created: boolean; write: HeldWrite }>;
  listHeldWrites(limit: number): Promise<HeldWrite[]>;
  recordAgentWrite(w: NewHeldWrite): Promise<{ created: boolean }>;
  refuseCommand(id: string, refusal: string): Promise<boolean>;
  commandRefusal(key: string): Promise<string | null>;
}
