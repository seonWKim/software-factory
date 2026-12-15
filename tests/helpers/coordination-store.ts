import type { CoordinationSettings } from "../../src/shared/stores/coordination.js";
import type { RunKind, WorkItemId, WorkItemPatch } from "../../src/shared/types.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { claimNext } from "./bus-claim.js";
import { issue, system, w1 } from "./store.js";

export const ALL: RunKind[] = ["triage", "implement", "review", "update", "resolve"];
export const WORKER = "src/worker/runner.ts"; // under a default hotspot folder (weight 3.0)
export const ok = { status: "succeeded" as const, summary: "", data: {} };

/** Item `n` set up with `patch` (stage RUNNING unless given) and one queued run per kind (default: implement). */
export async function item(store: FactoryStore, clock: FakeClock, n: number, patch: WorkItemPatch, kinds: RunKind[] = ["implement"]) {
  const { item } = await store.createWorkItem(issue(n), system);
  let version = 1;
  await store.transition({ id: item.id, expected_version: version++, patch: { stage: "RUNNING", ...patch }, actor: system, reason: "x" });
  for (const kind of kinds) {
    await store.transition({
      id: item.id, expected_version: version++, patch: {}, actor: system, reason: "x",
      enqueue: { kind, idempotency_key: `${n}:${kind}` },
    });
  }
  clock.advance(1_000); // created_at orders the items as written
  return item.id;
}
// Claims go through the bus claim after one run scheduler plan, which records the claim decisions (claimNext).
export const claim = (store: FactoryStore, clock: FakeClock, worker_id = w1, coordination?: CoordinationSettings) =>
  claimNext(store, clock, worker_id, ALL, coordination ? { coordination } : {});
export const runOf = async (store: FactoryStore, id: WorkItemId, kind: RunKind = "implement") =>
  (await store.listRuns(id)).find((r) => r.kind === kind)!;
