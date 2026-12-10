import type { DependencySource } from "../../src/shared/stores/coordination.js";
import type { DependencyLink } from "../../src/shared/stores/coordination.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import type { DependencyState, RunKind, SourceRef, WorkItemId, WorkItemPatch } from "../../src/shared/types.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { SourceAdapter } from "../../src/shared/source-adapter.js";
import { FakeAuth } from "./fakes/runner.js";
import { FakeSource } from "./fakes/source.js";
import { alice, cleanScanner, config, silent } from "./fakes/config.js";
import { claimNext } from "./bus-claim.js";
import { issue, newStore, system, w1 } from "./store.js";

export const ALL: RunKind[] = ["triage", "implement", "review", "update", "resolve"];

/** FakeSource that also offers dependency links and states, as the GitHub source does. */
export class DepSource extends FakeSource implements DependencySource {
  links = new Map<string, DependencyLink[]>();
  states = new Map<string, DependencyState>();
  async dependencyLinks(source: SourceRef): Promise<DependencyLink[]> {
    return this.links.get(source.id) ?? [];
  }
  async dependencyState(id: string): Promise<DependencyState> {
    return this.states.get(id) ?? "open";
  }
}

export async function setup(source: SourceAdapter = new DepSource()) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const controller = new ControllerRole({ store, source, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner });
  /** Issue `n` approved and implementing, with a queued implement run (or set up with `patch` and `kinds`). */
  const item = async (n: number, patch: WorkItemPatch = {}, kinds: RunKind[] = ["implement"]) => {
    const { item } = await store.createWorkItem(issue(n), system);
    let v = 1;
    await store.transition({
      id: item.id, expected_version: v++, actor: system, reason: "x",
      patch: { stage: "RUNNING", tier: 2, allowed_paths: ["lib/"], files_to_change: ["lib/x.ts"], ...patch },
    });
    for (const kind of kinds) {
      await store.transition({ id: item.id, expected_version: v++, patch: {}, actor: system, reason: "x", enqueue: { kind, idempotency_key: `${n}:${kind}` } });
    }
    // The poll's delivery of the issue, which reads its dependency links (design §5, 2026-11-07).
    await controller.handleEvent({ kind: "item_requested", source: issue(n).source, requester: alice, title: "t", body: "" });
    clock.advance(1_000);
    return item.id;
  };
  /** A worker's claim through the bus: the run scheduler's plan requests what may start, then the bus claim leases one. */
  const claim = () => claimNext(store, clock, w1, ALL);
  /** The runs the run scheduler's plan lets start: the dependency holds are checked here, not by the bus claim. */
  const planned = async () => (await store.planRunRequests({ workers: 4 })).request.map((r) => r.run);
  // claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e (Run scheduler records claim decisions) lands; only claimRun records claim decisions today.
  const claimRun = () => store.claimRun({ worker_id: w1, kinds: ALL, lease_ms: 60_000 });
  const get = async (id: WorkItemId) => (await store.getWorkItem(id))!;
  const queued = async (id: WorkItemId) => (await store.listRuns(id)).filter((r) => r.status === "queued");
  return { store, clock, controller, item, claim, planned, claimRun, get, queued };
}
