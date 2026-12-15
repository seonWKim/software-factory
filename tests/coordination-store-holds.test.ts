import { describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import type { CoordinationSettings } from "../src/shared/stores/coordination.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import { WORKER, item, claim, ok, runOf } from "./helpers/coordination-store.js";
import { BACKENDS, human, issue, system, w1, w2 } from "./helpers/store.js";
describe.each(BACKENDS)("coordination in the store: $name", ({ make }) => {
  describe("/approve on a cost hold", () => {
    it("records the approval with the approver's user ID; the next claim takes the run", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { files_to_change: [WORKER] });
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      await claim(store, clock);
      expect(await claim(store, clock, w2)).toBeNull();
      const run = await runOf(store, b);
      const current = (await store.getWorkItem(b))!;
      const r = await store.approveClaimHold({ id: b, expected_version: current.version, actor: human as never, run_id: run.id });
      expect(r).toMatchObject({ ok: true, decision: { approved_by: "github:1" } });
      const change = (await store.listStateChanges(b)).at(-1)!;
      expect(change).toMatchObject({
        reason: "coordination_approved", actor: human, changes: {}, detail: { run_id: run.id, holder: "#1", cost: 3, threshold: 2.5 },
      });
      expect(await claim(store, clock, w2)).toMatchObject({ id: run.id, status: "running" });
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ decision: "approved", approved_by: "github:1" });
    });

    it("a run that is not held is refused and nothing changes", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: ["lib/a.ts"] });
      const it0 = (await store.getWorkItem(a))!;
      const r = await store.approveClaimHold({ id: a, expected_version: it0.version, actor: human as never, run_id: (await runOf(store, a)).id });
      expect(r).toEqual({ ok: false, reason: "not_held" });
      expect((await store.getWorkItem(a))!.version).toBe(it0.version);
    });
  });

  describe("hold_policy (issue #314)", () => {
    const MIN = 60_000;
    const policy = (p: Partial<CoordinationSettings>) => ({ ...DEFAULT_COORDINATION, ...p });
    const claimWith = (store: FactoryStore, clock: FakeClock, coordination: CoordinationSettings, worker_id = w2) => claim(store, clock, worker_id, coordination);
    /** Item 1 running, item 2 queued and sharing `file` with it. */
    async function heldPair(file = "lib/a.ts") {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: [file, "lib/b.ts", "lib/c.ts"] });
      const b = await item(store, clock, 2, { files_to_change: [file, "lib/b.ts", "lib/c.ts"] });
      expect((await claim(store, clock, w1))?.work_item_id).toBe(a);
      return { store, clock, a, b };
    }

    it("run_after_minutes 20: not claimed at 19 minutes, claimed at 20; the decision is timed_out with holder and cost", async () => {
      const { store, clock, a, b } = await heldPair();
      const s = policy({ hold_policy: { mode: "run_after_minutes", minutes: 20 } });
      expect(await claimWith(store, clock, s)).toBeNull();
      const [held] = await store.listClaimDecisions(b);
      expect(held).toMatchObject({ decision: "held", holder_work_item_id: a, cost: 3 });
      clock.advance(19 * MIN);
      expect(await claimWith(store, clock, s)).toBeNull();
      clock.advance(MIN);
      expect(await claimWith(store, clock, s)).toMatchObject({ work_item_id: b, kind: "implement" });
      expect(await store.listClaimDecisions(b)).toMatchObject([
        { decision: "timed_out", holder_work_item_id: a, holder_ref: "#1", holder_kind: "running", cost: 3, threshold: 2.5, held_since: held!.held_since },
      ]);
    });

    it("run: a held run is claimed at once; the decision is overlap_allowed with holder and cost", async () => {
      const { store, clock, a, b } = await heldPair();
      expect(await claimWith(store, clock, policy({ hold_policy: { mode: "run" } }))).toMatchObject({ work_item_id: b });
      expect(await store.listClaimDecisions(b)).toMatchObject([
        { decision: "overlap_allowed", holder_work_item_id: a, holder_kind: "running", cost: 3, threshold: 2.5 },
      ]);
    });

    it("hold: the run stays held however long, and /approve still lifts it", async () => {
      const { store, clock, b } = await heldPair();
      const hold = policy({ hold_policy: { mode: "hold" } });
      expect(await claimWith(store, clock, hold)).toBeNull();
      clock.advance(24 * 60 * MIN);
      expect(await claimWith(store, clock, hold)).toBeNull();
      expect(await store.listClaimDecisions(b)).toMatchObject([{ decision: "held" }]);
      const run = await runOf(store, b);
      const it0 = (await store.getWorkItem(b))!;
      expect(await store.approveClaimHold({ id: b, expected_version: it0.version, actor: human as never, run_id: run.id })).toMatchObject({ ok: true });
      expect(await claimWith(store, clock, hold)).toMatchObject({ id: run.id });
    });

    it("the default is run_after_minutes 120: a run held two hours is claimed and its decision is timed_out", async () => {
      expect(DEFAULT_COORDINATION.hold_policy).toEqual({ mode: "run_after_minutes", minutes: 120 });
      const { store, clock, b } = await heldPair();
      expect(await claim(store, clock, w2)).toBeNull();
      clock.advance(119 * MIN);
      expect(await claim(store, clock, w2)).toBeNull();
      clock.advance(MIN);
      expect(await claim(store, clock, w2)).toMatchObject({ work_item_id: b, kind: "implement" });
      expect(await store.listClaimDecisions(b)).toMatchObject([{ decision: "timed_out", holder_kind: "running" }]);
    });

    it("a hold keeps its start when its holder changes, so the run_after_minutes timer does not restart", async () => {
      const { store, clock } = await make();
      const s = policy({ hold_policy: { mode: "run_after_minutes", minutes: 20 } });
      await item(store, clock, 1, { stage: "REVIEW", change_ref: "91", pr_files: [WORKER] }, []);
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      expect(await claimWith(store, clock, s)).toBeNull();
      const [first] = await store.listClaimDecisions(b);
      expect(first).toMatchObject({ decision: "held", holder_ref: "#91" });
      clock.advance(10 * MIN);
      // A second PR that shares more files takes over as the named holder.
      await item(store, clock, 3, { stage: "REVIEW", change_ref: "93", pr_files: [WORKER, "SET_UP.md"] }, []);
      const it2 = (await store.getWorkItem(b))!;
      await store.transition({ id: b, expected_version: it2.version, actor: system, reason: "x", patch: { files_to_change: [WORKER, "SET_UP.md"] } });
      expect(await claimWith(store, clock, s)).toBeNull();
      const [second] = await store.listClaimDecisions(b);
      expect(second).toMatchObject({ decision: "held", holder_ref: "#93", held_since: first!.held_since });
      expect(second!.at).not.toBe(first!.at);
      clock.advance(10 * MIN);
      expect(await claimWith(store, clock, s)).toMatchObject({ work_item_id: b });
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ decision: "timed_out", holder_ref: "#93", held_since: first!.held_since });
    });

    it("dependency holds never time out nor become overlap_allowed", async () => {
      // Held by a dependency and by cost against a running item at once.
      const { store, clock, b: a } = await heldPair();
      await store.replaceDependencyEdges(a, [{ depends_on: "o/r#92", kind: "depends_on" }]);
      const before = await store.listClaimDecisions(a); // a dependency hold writes no decision of its own
      for (const hold_policy of [{ mode: "run" }, { mode: "run_after_minutes", minutes: 1 }] as const) {
        clock.advance(60 * MIN);
        expect(await claimWith(store, clock, policy({ hold_policy }))).toBeNull();
      }
      expect(await store.listClaimDecisions(a)).toEqual(before);
    });

    it("hotspot_mode hold: a hotspot cost stays held under run and run_after_minutes; with the default it follows hold_policy", async () => {
      for (const hold_policy of [{ mode: "run" }, { mode: "run_after_minutes", minutes: 1 }] as const) {
        const { store, clock, b } = await heldPair(WORKER);
        expect(await claimWith(store, clock, policy({ hold_policy, hotspot_mode: "hold" }))).toBeNull();
        clock.advance(60 * MIN);
        expect(await claimWith(store, clock, policy({ hold_policy, hotspot_mode: "hold" }))).toBeNull();
        expect(await store.listClaimDecisions(b)).toMatchObject([{ decision: "held" }]);
        expect(await claimWith(store, clock, policy({ hold_policy }))).toMatchObject({ work_item_id: b });
      }
      // hotspot_mode hold leaves a cost of ordinary files to the policy.
      const { store, clock, b } = await heldPair();
      expect(await claimWith(store, clock, policy({ hold_policy: { mode: "run" }, hotspot_mode: "hold" }))).toMatchObject({ work_item_id: b });
    });

  });
});
