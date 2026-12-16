import { describe, expect, it } from "vitest";
import type { WorkItemId } from "../src/shared/types.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import { WORKER, item, claim, ok, runOf } from "./helpers/coordination-store.js";
import { BACKENDS, human, system, w2 } from "./helpers/store.js";
describe.each(BACKENDS)("coordination in the store: $name", ({ make }) => {
  describe("oldest held first (design 05-dependencies, 2026-11-23)", () => {
    const finish = async (store: FactoryStore, id: WorkItemId) => {
      const r = await runOf(store, id);
      await store.completeRun(r.id, r.lease!.token, ok);
    };
    const merge = async (store: FactoryStore, id: WorkItemId) => {
      const it = (await store.getWorkItem(id))!;
      await store.transition({ id, expected_version: it.version, actor: system, reason: "pr_merged", patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "abc" } });
    };
    /** Holds `id`'s queued implement run, approves it, and claims: the approved run starts. */
    const approved = async (store: FactoryStore, clock: FakeClock, id: WorkItemId) => {
      expect(await claim(store, clock, w2)).toBeNull();
      const it = (await store.getWorkItem(id))!;
      expect(await store.approveClaimHold({ id, expected_version: it.version, actor: human as never, run_id: (await runOf(store, id)).id })).toMatchObject({ ok: true });
      return claim(store, clock, w2);
    };
    /** B running; A shares WORKER with it (held), and SET_UP.md with what comes later. */
    async function heldBehindB() {
      const { store, clock } = await make();
      const b = await item(store, clock, 1, { files_to_change: [WORKER] });
      expect((await claim(store, clock))?.work_item_id).toBe(b);
      const a = await item(store, clock, 2, { files_to_change: [WORKER, "SET_UP.md"] });
      expect(await claim(store, clock)).toBeNull();
      expect(await store.listClaimDecisions(a)).toMatchObject([{ decision: "held", holder_work_item_id: b, holder_kind: "running" }]);
      clock.advance(10 * 60_000);
      return { store, clock, a, b };
    }

    it("A is held behind B; C, queued after A's hold began, overlaps A: when B merges A is claimed and C stays held behind A", async () => {
      const { store, clock, a, b } = await heldBehindB();
      const c = await item(store, clock, 3, { files_to_change: ["SET_UP.md"] });
      // C overlaps only A, a queued run that is itself held: C waits behind it instead of going first.
      expect(await claim(store, clock)).toBeNull();
      expect(await store.listClaimDecisions(c)).toMatchObject([{ decision: "held", holder_work_item_id: a, holder_kind: "waiting" }]);
      await finish(store, b);
      await merge(store, b);
      clock.advance(60_000);
      expect((await claim(store, clock))?.work_item_id).toBe(a);
      expect(await claim(store, clock, w2)).toBeNull();
      expect(await store.listClaimDecisions(c)).toMatchObject([{ decision: "held", holder_work_item_id: a, holder_kind: "running" }]);
    });

    it("a running item whose implement run started after the hold began does not hold it", async () => {
      const { store, clock, a, b } = await heldBehindB();
      // D overlaps A and starts after A's hold began (waiting behind A, then /approve).
      const d = await item(store, clock, 3, { files_to_change: ["SET_UP.md", "lib/d.ts"] });
      expect(await approved(store, clock, d)).toMatchObject({ work_item_id: d });
      clock.advance(60_000);
      await finish(store, b); // B's run ends: only D, started after A's hold, still overlaps A
      expect(await claim(store, clock)).toMatchObject({ work_item_id: a });
    });

    it("an open PR whose item's implement run started after the hold began does not hold it; a PR with no recorded run does", async () => {
      const { store, clock, a, b } = await heldBehindB();
      const d = await item(store, clock, 3, { files_to_change: ["SET_UP.md"] });
      expect(await approved(store, clock, d)).toMatchObject({ work_item_id: d });
      await finish(store, d);
      const dv = (await store.getWorkItem(d))!;
      await store.transition({ id: d, expected_version: dv.version, actor: system, reason: "x", patch: { stage: "REVIEW", change_ref: "93", pr_files: ["SET_UP.md"] } });
      // A PR the store has no implement run for counts as started before any hold.
      const old = await item(store, clock, 4, { stage: "REVIEW", change_ref: "94", pr_files: [WORKER] }, []);
      await finish(store, b);
      expect(await claim(store, clock)).toBeNull();
      expect(await store.listClaimDecisions(a)).toMatchObject([{ decision: "held", holder_work_item_id: old, holder_kind: "pr" }]);
      // That PR's files change so it no longer overlaps: only D's PR, started after A's hold began, is left.
      const ov = (await store.getWorkItem(old))!;
      await store.transition({ id: old, expected_version: ov.version, actor: system, reason: "x", patch: { pr_files: ["lib/other.ts"] } });
      expect(await claim(store, clock)).toMatchObject({ work_item_id: a });
    });

    it("when the named blocker merges, an item that started after the hold began still does not hold it", async () => {
      const { store, clock, a, b } = await heldBehindB();
      const d = await item(store, clock, 3, { files_to_change: ["SET_UP.md"] });
      expect(await approved(store, clock, d)).toMatchObject({ work_item_id: d });
      await finish(store, b);
      await merge(store, b);
      expect(await store.listClaimDecisions(a)).toEqual([]); // no reader sees a decision naming the merged item
      expect(await claim(store, clock)).toMatchObject({ work_item_id: a });
    });

    it("when the named blocker merges, a re-hold keeps the hold's start, so the limit counts from the first hold", async () => {
      const { store, clock, a, b } = await heldBehindB();
      const start = (await store.listClaimDecisions(a))[0]!.held_since;
      const old = await item(store, clock, 3, { stage: "REVIEW", change_ref: "94", pr_files: [WORKER] }, []);
      await finish(store, b);
      await merge(store, b);
      clock.advance(60_000);
      expect(await claim(store, clock, w2)).toBeNull(); // the default hold_policy: run_after_minutes, 120
      expect(await store.listClaimDecisions(a)).toMatchObject([{ decision: "held", holder_work_item_id: old, held_since: start }]);
      clock.advance(110 * 60_000);
      expect(await claim(store, clock, w2)).toMatchObject({ work_item_id: a });
      expect(await store.listClaimDecisions(a)).toMatchObject([{ decision: "timed_out", held_since: start }]);
    });
  });

  describe("dependencies", () => {
    it("an unmerged dependency edge holds the implement run; merged, it is claimable on the next claim", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: ["lib/a.ts"] });
      await store.replaceDependencyEdges(a, [{ depends_on: "o/r#92", kind: "depends_on" }]);
      expect(await claim(store, clock)).toBeNull();
      expect(await store.setDependencyState(a, "o/r#92", "merged")).toBe(true);
      expect(await claim(store, clock)).toMatchObject({ work_item_id: a });
    });

    it("a dependency that is a work item counts as merged once it closed completed with a merge sha", async () => {
      const { store, clock } = await make();
      const dep = await item(store, clock, 92, { stage: "REVIEW", change_ref: "192" }, []);
      const a = await item(store, clock, 1, { files_to_change: ["lib/a.ts"] });
      await store.replaceDependencyEdges(a, [{ depends_on: "o/r#92", kind: "sub_issue" }]);
      expect(await claim(store, clock)).toBeNull();
      const d = (await store.getWorkItem(dep))!;
      await store.transition({
        id: dep, expected_version: d.version, actor: system, reason: "pr_merged",
        patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "abc" },
      });
      expect(await claim(store, clock)).toMatchObject({ work_item_id: a });
    });

    it("blocked_on: dependency holds the run even with no edge; review runs of other items are not held", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { blocked_on: "dependency", blocked_reason: "waiting for #92 to merge" });
      expect(await claim(store, clock)).toBeNull();
    });

    it("replaceDependencyEdges is idempotent, keeps the state of kept edges and drops the others", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, {});
      await store.replaceDependencyEdges(a, [{ depends_on: "o/r#2", kind: "depends_on" }, { depends_on: "o/r#3", kind: "blocked_by" }]);
      await store.setDependencyState(a, "o/r#2", "merged");
      const edges = await store.replaceDependencyEdges(a, [
        { depends_on: "o/r#2", kind: "depends_on" },
        { depends_on: "o/r#4", kind: "sub_issue" },
        { depends_on: "o/r#4", kind: "blocked_by" },
      ]);
      expect(edges.map((e) => [e.depends_on, e.kind, e.state])).toEqual([
        ["o/r#2", "depends_on", "merged"],
        ["o/r#4", "sub_issue", "open"],
      ]);
      expect((await store.listDependencyEdges({ depends_on: "o/r#4" })).map((e) => e.work_item_id)).toEqual([a]);
      expect(await store.setDependencyState(a, "o/r#9", "merged")).toBe(false);
    });
  });
});
