import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { Run, RunKind } from "../../src/shared/types.js";
import { claimNext } from "./bus-claim.js";

// A test's worker tick with the run requests published first, as the controller's run scheduler publishes them: the
// worker's bus claim finds its run on runs.requests and the claimRun fallback is not what leases it.

type Options = NonNullable<Parameters<typeof claimNext>[4]>;
type Clock = { now(): Date };

/** With claimNext's arguments: one run scheduler step, then worker `id`'s bus claim of `kinds`; the leased run. */
export function requestThenTick(store: FactoryStore, clock: Clock, id: string, kinds: readonly RunKind[], o?: Options): Promise<Run | null>;
/** With a `tick` (a worker's `tick()`): one run scheduler step, then the tick; its result. */
export function requestThenTick<T>(store: FactoryStore, clock: Clock, tick: () => Promise<T>, o?: Options): Promise<T>;
export async function requestThenTick(
  store: FactoryStore, clock: Clock, idOrTick: string | (() => Promise<unknown>), kindsOrOptions?: readonly RunKind[] | Options, o: Options = {},
): Promise<unknown> {
  if (typeof idOrTick === "string") return claimNext(store, clock, idOrTick, kindsOrOptions as readonly RunKind[], o);
  // claimNext offering no kind plans, withdraws and requests, and leases nothing.
  await claimNext(store, clock, "request-only", [], (kindsOrOptions as Options | undefined) ?? {});
  return idOrTick();
}
