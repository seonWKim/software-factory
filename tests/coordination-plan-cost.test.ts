import { describe, expect, it } from "vitest";
import { coordinationConfig } from "../src/core/config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { config } from "./helpers/fakes/config.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { planInputOf } from "./helpers/plan-input.js";
import { issue, newStore, system } from "./helpers/store.js";

const HOTSPOT = "src/worker/runner.ts";

describe("max_coordination_cost reaches the run scheduler's plan (design §5, 2026-11-03)", () => {
  it("the run scheduler passes config.coordination to planRunRequests, and leaves it out when the config has none", async () => {
    const coordination = coordinationConfig({ max_coordination_cost: 10 });
    expect((await planInputOf({ ...config, coordination })).coordination).toEqual(coordination);
    expect((await planInputOf(config)).coordination).toBeUndefined();
  });

  it("a threshold read from the config changes the plan: two items sharing a hotspot run in parallel at 10, not at 2.5", async () => {
    for (const [raw, both] of [[{}, false], [{ max_coordination_cost: 10 }, true]] as const) {
      const clock = new FakeClock();
      const { store } = await newStore(clock);
      const runs = [];
      for (const n of [1, 2]) {
        const { item } = await store.createWorkItem(issue(n), system);
        await store.transition({
          id: item.id, expected_version: 1, actor: system, reason: "x",
          patch: { stage: "RUNNING", tier: 2, allowed_paths: ["src/"], files_to_change: [HOTSPOT] },
        });
        const t = await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: `${n}` } });
        if (!t.ok) throw new Error(t.reason);
        runs.push(t.enqueued!);
        clock.advance(1_000);
      }
      // Item 1's run runs; the plan then requests item 2's only when the shared hotspot costs no more than the threshold.
      expect(await claimRequested(store, clock, runs[0]!, "w1")).not.toBeNull();
      const plan = await store.planRunRequests({ workers: 4, coordination: coordinationConfig(raw) });
      expect(plan.request.map((r) => r.run.id)).toEqual(both ? [runs[1]!.id] : []);
    }
  });
});
