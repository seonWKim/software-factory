import { describe, expect, it } from "vitest";
import { WORKER, item, claim, ok, runOf } from "./helpers/coordination-store.js";
import { BACKENDS, human, system, w2 } from "./helpers/store.js";
describe.each(BACKENDS)("coordination in the store: $name", ({ make }) => {
  describe("open PRs", () => {
    it("an open PR holds a conflicting waiting item with no run active for the PR's item; the PR's stored file list is used", async () => {
      const { store, clock } = await make();
      const pr = await item(store, clock, 1, { stage: "REVIEW", change_ref: "92", allowed_paths: ["lib/"], pr_files: [WORKER] }, []);
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      expect(await claim(store, clock)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({
        decision: "held", holder_work_item_id: pr, holder_ref: "#92", holder_kind: "pr", cost: 3, fallback: false,
      });
      // The stored list decides: allowed_paths ["lib/"] would not overlap at all.
      const other = await make();
      await item(other.store, other.clock, 1, { stage: "REVIEW", change_ref: "92", allowed_paths: [WORKER], pr_files: ["lib/x.ts"] }, []);
      await item(other.store, other.clock, 2, { files_to_change: [WORKER] });
      expect(await claim(other.store, other.clock)).not.toBeNull();
    });

    it("a PR opened before PR file lists were stored falls back to its allowed_paths, and the decision says so", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { stage: "REVIEW", change_ref: "92", allowed_paths: ["src/worker/"], pr_files: null }, []);
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      expect(await claim(store, clock)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ holder_ref: "#92", holder_kind: "pr", fallback: true, cost: 3 });
    });

    it("a closed item's PR holds nothing, and an item with a PR is never cost-held itself", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { stage: "CLOSED", close_reason: "completed", change_ref: "91", pr_files: [WORKER] }, []);
      await item(store, clock, 2, { stage: "REVIEW", change_ref: "92", pr_files: [WORKER] }, []);
      // A review fix on PR 93: conflicts with PR 92 are handled at merge, not by holding the fix.
      const fix = await item(store, clock, 3, { change_ref: "93", pr_files: [WORKER] });
      expect(await claim(store, clock)).toMatchObject({ work_item_id: fix });
    });
  });

  describe("deadlock rule and kinds", () => {
    it("three items holding each other: the oldest run is claimed, the others wait for it", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: [WORKER] });
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      const c = await item(store, clock, 3, { files_to_change: [WORKER] });
      const first = (await claim(store, clock))!;
      expect(first.work_item_id).toBe(a);
      expect((await store.listClaimDecisions(a))[0]).toMatchObject({ decision: "deadlock", holder_kind: "waiting" });
      expect(await claim(store, clock, w2)).toBeNull();
      for (const id of [b, c]) expect((await store.listClaimDecisions(id))[0]).toMatchObject({ decision: "held", holder_work_item_id: a });
      await store.completeRun(first.id, first.lease!.token, ok);
      expect((await claim(store, clock, w2))?.work_item_id).toBe(b);
    });

    it("two queued items that hold each other and an open PR: the decisions name the PR; once it merges they stop naming it at once and the oldest is claimed", async () => {
      const { store, clock } = await make();
      const pr = await item(store, clock, 1, { stage: "REVIEW", change_ref: "92", pr_files: ["SET_UP.md"] }, []);
      const a = await item(store, clock, 2, { files_to_change: [WORKER, "SET_UP.md"] });
      const b = await item(store, clock, 3, { files_to_change: [WORKER, "SET_UP.md"] });
      expect(await claim(store, clock)).toBeNull();
      // Each also shares more (6.0) with the other than with the PR (3.0), but the PR is what holds them.
      for (const id of [a, b]) {
        expect(await store.listClaimDecisions(id)).toMatchObject([{ decision: "held", holder_work_item_id: pr, holder_kind: "pr", cost: 3 }]);
      }
      // The merge path closes the item: no decision names it from that commit on, before any claim runs.
      const it = (await store.getWorkItem(pr))!;
      await store.transition({
        id: pr, expected_version: it.version, actor: system, reason: "pr_merged",
        patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "abc" },
      });
      expect(await store.listClaimDecisions(a)).toEqual([]);
      expect(await store.listClaimDecisions(b)).toEqual([]);
      // Now they hold only each other: the oldest goes first, the other waits for it.
      expect((await claim(store, clock))?.work_item_id).toBe(a);
      expect(await claim(store, clock, w2)).toBeNull();
      expect(await store.listClaimDecisions(b)).toMatchObject([{ decision: "held", holder_work_item_id: a, holder_kind: "running" }]);
    });

    it("a newer run that overlaps an older held run (an open PR holds it) waits behind it instead of going first", async () => {
      const { store, clock } = await make();
      const pr = await item(store, clock, 1, { stage: "REVIEW", change_ref: "92", pr_files: ["SET_UP.md"] }, []);
      const older = await item(store, clock, 2, { files_to_change: ["SET_UP.md", WORKER] });
      const younger = await item(store, clock, 3, { files_to_change: [WORKER] });
      expect(await claim(store, clock)).toBeNull();
      expect((await store.listClaimDecisions(older))[0]).toMatchObject({ decision: "held", holder_kind: "pr" });
      expect((await store.listClaimDecisions(younger))[0]).toMatchObject({ decision: "held", holder_work_item_id: older, holder_kind: "waiting" });
      // The PR merges: the older run starts first, the younger one waits for it.
      const it = (await store.getWorkItem(pr))!;
      await store.transition({ id: pr, expected_version: it.version, actor: system, reason: "pr_merged", patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "abc" } });
      expect((await claim(store, clock))?.work_item_id).toBe(older);
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(younger))[0]).toMatchObject({ decision: "held", holder_work_item_id: older, holder_kind: "running" });
    });

    it("closing an item keeps an approval of a run it held", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: [WORKER] });
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      const first = (await claim(store, clock))!;
      expect(await claim(store, clock, w2)).toBeNull();
      const run = await runOf(store, b);
      const before = (await store.getWorkItem(b))!;
      expect(await store.approveClaimHold({ id: b, expected_version: before.version, actor: human as never, run_id: run.id })).toMatchObject({ ok: true });
      await store.completeRun(first.id, first.lease!.token, ok);
      const it = (await store.getWorkItem(a))!;
      await store.transition({ id: a, expected_version: it.version, actor: system, reason: "x", patch: { stage: "CLOSED", close_reason: "completed" } });
      expect(await store.listClaimDecisions(b)).toMatchObject([{ holder_work_item_id: a, approved_by: human.id }]);
    });

    it("triage and review runs are never held by the coordination rule", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: [WORKER] });
      expect((await claim(store, clock))?.work_item_id).toBe(a);
      // Same hotspot, but triage and review runs: both claimed while a's implement run holds the file.
      const b = await item(store, clock, 2, { stage: "REVIEW", change_ref: "92", files_to_change: [WORKER], pr_files: [WORKER] }, ["review"]);
      const c = await item(store, clock, 3, { stage: "NEW", files_to_change: [WORKER] }, ["triage"]);
      const kinds = [(await claim(store, clock, w2))!, (await claim(store, clock, w2))!].map((r) => [r.work_item_id, r.kind]);
      expect(kinds).toEqual([[b, "review"], [c, "triage"]]);
      expect(await store.listClaimDecisions(b)).toEqual([]);
      expect(await store.listClaimDecisions(c)).toEqual([]);
    });
  });
});
