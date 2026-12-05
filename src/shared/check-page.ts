// The check page's routine findings, caps and fingerprints (design 08-schedules-actions). Pure.

import { outcomeCost, type Run, type SourceRef, type Timestamp, type WorkItem } from "./types.js";
import { cyrb53 } from "./hash.js";
import type { Routine } from "./stores/routines.js";
import { DAY_MS } from "./time.js";

/** How long a snoozed suggestion stays out of the pending list: 14 days. */
export const SNOOZE_MS = 14 * DAY_MS;

/** blocked_reason of a routine run held at its daily cap; and the reasons of the `/approve` and `/reject` that answer it. */
export const ROUTINE_CAP = "routine_cap";

export const ROUTINE_CAP_APPROVED = "routine_cap_approved";

export const ROUTINE_CAP_REJECTED = "routine_cap_rejected";

/** The cost of the last finished routine run among `runs` (by finish time); 0 with none or with no stored cost. */
export function lastCost(runs: readonly Run[]): number {
  const last = runs.filter((r) => r.kind === "routine" && r.finished_at !== null).sort((a, b) => (a.finished_at! < b.finished_at! ? -1 : 1)).at(-1);
  return last ? (outcomeCost(last.outcome) ?? 0) : 0;
}

/** Whether a finished run's cost is over its routine's per-run cap. */
export const overRunCap = (r: Pick<Routine, "run_cap_usd">, cost: number | null): boolean => r.run_cap_usd !== null && cost !== null && cost > r.run_cap_usd;

export const local = (id: string): SourceRef => ({ type: "local", id, link: `local:${id}` });

export const CARRIER = "routine:";

export const HOLD = "routine-cap:";

/** The local system item that carries a routine's runs. */
export const carrierSource = (routine_id: string): SourceRef => local(`${CARRIER}${routine_id}`);

/** The routine a carrier item carries; null for any other item. */
export const routineOfCarrier = (it: Pick<WorkItem, "source">): string | null => (it.source.type === "local" && it.source.id.startsWith(CARRIER) ? it.source.id.slice(CARRIER.length) : null);

/** The routine and slot a hold item holds; null for any other item. */
export function routineOfHold(it: Pick<WorkItem, "source">): { routine_id: string; slot: string } | null {
  if (it.source.type !== "local" || !it.source.id.startsWith(HOLD)) return null;
  const rest = it.source.id.slice(HOLD.length), at = rest.lastIndexOf("@");
  return at <= 0 ? null : { routine_id: rest.slice(0, at), slot: rest.slice(at + 1) };
}

/** The run key of `routine_id`'s run for `slot`: a second fire of one slot queues nothing. */
export const routineRunKey = (routine_id: string, slot: string): string => `routine:${routine_id}:${slot}`;

/** The slot of routine `routine_id`'s run keyed `key` (routineRunKey); null for another key. */
export function slotOfRun(routine_id: string, key: string): Timestamp | null {
  const prefix = routineRunKey(routine_id, "");
  return key.startsWith(prefix) && key.length > prefix.length ? (key.slice(prefix.length) as Timestamp) : null;
}

/** A finding's fingerprint: its text lowercased, whitespace collapsed and end punctuation dropped, hashed. */
export const fingerprint = (text: string): string => cyrb53(text.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!;:,]+$/, ""));

/**
 * The finding texts of a routine run's stored answer (`data.routine`, src/worker/runs/routine/routine.run.ts): none
 * for `pass` or an answer that does not parse, and no empty text. Read here as well, since the worker imports no core/.
 */
export function routineFindings(answer: unknown): string[] {
  const o = typeof answer === "object" && answer !== null ? (answer as { verdict?: unknown; findings?: unknown }) : {};
  if (o.verdict !== "bug" || !Array.isArray(o.findings)) return [];
  return (o.findings as { text?: unknown }[]).flatMap((f) => (typeof f?.text === "string" && f.text.trim() !== "" ? [f.text.trim()] : []));
}
