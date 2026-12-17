import { describe, expect, it } from "vitest";
import { BACKENDS } from "./helpers/store.js";
import { batchRuns, DIR, factory, git, landed } from "./helpers/merge-queue-batch-fixture.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// The merge queue's batch check (design 10-event-driven, 2026-12-11): when two or more entries wait and none is being
// checked, one merge-check run merges up to 5 of them in queue order and runs the checks once. Green: each lands as
// its own merge commit, in queue order. A conflicting branch is dropped from the batch and starts its own resolve run.
// Red: the first half is checked as a new batch (bisect) until one entry is blamed; it goes back to its fix run and
// the rest land. The first item always checks alone (it enters an idle queue); the items that queue behind it batch.

for (const backend of BACKENDS) {
  describe(`merge queue batch (${backend.name})`, { timeout: 180_000 }, () => {
    it("3 green items land after one test run, each as its own merge commit, in queue order", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["c.yml", "c\n"], ["d.yml", "d\n"]]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      await f.mergeAll([a, b, c, d]);

      // a was checked alone; b, c and d waited behind it and were checked together by one run.
      expect(await batchRuns(f, [a, b, c, d])).toEqual([{ branches: 3, result: "green" }]);
      expect((await f.checkRuns(a, b, c, d))).toHaveLength(2);
      expect(landed(f.repo)).toEqual([a, b, c, d].map((_, i) => ({ merge: true, files: [`${"abcd"[i]}.yml`] })));
      for (const id of [a, b, c, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      for (const id of [b, c, d]) expect((await f.entriesOf(id)).map((e) => e.state)).toEqual(["merged"]);
    });

    it("a conflicting item leaves the batch and gets a resolve run; the other items land", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["shared.yml", "b\n"], ["shared.yml", "c\n"], ["d.yml", "d\n"]]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      await f.mergeAll([a, b, c, d]);

      const runs = await batchRuns(f, [a, b, c, d]);
      expect(runs).toEqual([{ branches: 3, result: "green" }]);
      const dropped = (await f.checkRuns(d)).find((r) => r.idempotency_key.includes(":batch:"))?.outcome;
      expect(dropped?.status === "succeeded" ? dropped.data.dropped : null).toEqual([expect.objectContaining({ conflicts: [`${DIR}/shared.yml`] })]);
      for (const id of [a, b, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      expect(landed(f.repo).map((l) => l.files)).toEqual([["a.yml"], ["shared.yml"], ["d.yml"]]);
      // c left the queue and its own resolve run started (the item is not merged).
      expect((await f.entriesOf(c)).map((e) => e.state)).toEqual(["removed"]);
      expect((await f.store.listRuns(c)).some((r) => r.kind === "resolve")).toBe(true);
      expect(await f.store.getWorkItem(c)).toMatchObject({ merge_sha: null });
    });

    it("one red item in a batch of 4 is found by bisect and sent back to its fix run; the other 3 land", async () => {
      // y breaks the checks only together with x, which is ahead of it in the batch.
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["x.yml", "x\n"], ["y.yml", "y\n"], ["e.yml", "e\n"]]);
      const [a, b, x, y, e] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("x"), await f.toMergePending("y"), await f.toMergePending("e")] as const;
      await f.mergeAll([a, b, x, y, e]);

      const runs = await batchRuns(f, [a, b, x, y, e]);
      expect(runs).toContainEqual({ branches: 4, result: "red" });
      expect(runs.length).toBeGreaterThan(1);
      expect(await f.store.getWorkItem(y)).toMatchObject({ stage: "RUNNING", loop_count: 1, merge_sha: null });
      expect((await f.store.listStateChanges(y)).map((c) => c.reason)).toContain("merge_check_failed");
      expect((await f.entriesOf(y)).map((en) => en.state)).toEqual(["removed"]);
      for (const id of [a, b, x, e]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      expect(landed(f.repo).map((l) => l.files.join())).toEqual(["a.yml", "b.yml", "x.yml", "e.yml"]);
    });

    it("a single waiting item is checked alone, with no batch", async () => {
      const f = await factory(backend, [["a.yml", "a\n"]]);
      const a = await f.toMergePending("a");
      await f.mergeAll([a]);
      const runs = await f.checkRuns(a);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.idempotency_key).not.toContain(":batch:");
      expect((runs[0]!.input?.merge_check as { branches: string[] }).branches).toHaveLength(1);
      expect((await f.entriesOf(a)).map((e) => ({ state: e.state, batch_id: e.batch_id }))).toEqual([{ state: "merged", batch_id: null }]);
      expect(await f.store.getWorkItem(a)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    });

    it("the batch is stored on the entries: a repeated or second queue step continues it, queuing its run once", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["c.yml", "c\n"]]);
      const [a, b, c] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c")] as const;
      const queue = await f.controller.unit("merge-queue");
      for (const id of [a, b, c]) await f.merge(id);
      await f.controller.tickCommands();
      // Drive a's solo check and landing until b and c wait as one batch.
      let batchId: string | null = null;
      for (let i = 0; i < 40 && batchId === null; i++) {
        await requestThenTick(f.store, f.clock, () => f.worker.tick());
        await f.controller.tickRuns();
        batchId = (await f.entriesOf(b))[0]?.batch_id ?? null;
      }
      expect(batchId).not.toBeNull();
      await Promise.all([queue.queueStep(), queue.queueStep()]);
      await queue.queueStep();
      const entries = await Promise.all([b, c].map(async (id) => (await f.entriesOf(id))[0]!));
      expect(entries.map((e) => e.state)).toEqual(["checking", "checking"]);
      expect(new Set(entries.map((e) => e.batch_id))).toEqual(new Set([batchId]));
      expect(new Set(entries.map((e) => e.run_key)).size).toBe(1);
      expect(await batchRuns(f, [a, b, c])).toHaveLength(1);
    });

    /** b, c and y wait as one batch behind a; its red result is in, so they split: the state when main moves. */
    const split = async () => {
      const f = await factory(backend, [["x.yml", "x\n"], ["b.yml", "b\n"], ["c.yml", "c\n"], ["y.yml", "y\n"]]);
      const ids = [await f.toMergePending("x"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("y")] as const;
      for (const id of ids) await f.merge(id);
      await f.controller.tickCommands();
      const entry = async (id: (typeof ids)[number]) => (await f.entriesOf(id))[0]!;
      for (let i = 0; i < 40 && (await entry(ids[3])).suspect_head === null; i++) {
        await requestThenTick(f.store, f.clock, () => f.worker.tick());
        await f.controller.tickRuns();
      }
      return { f, ids, entry };
    };

    it("after main moves, a red batch is not repeated: each of its entries is checked alone, and the green ones land", async () => {
      const { f, ids, entry } = await split();
      const [, b, c, y] = ids;
      const full = { branches: 3, result: "red" };
      expect((await batchRuns(f, ids)).filter((r) => r.branches === 3)).toEqual([full]);
      // Every branch of the red batch is remembered in the store, at its head.
      for (const id of [b, c, y]) {
        const branch = (await f.controller.unit("local-merge")).branchOf((await f.store.getWorkItem(id))!);
        expect((await entry(id)).suspect_head).toBe(git(f.repo, "rev-parse", branch));
      }
      f.commitOnMain("moved.md", "main moved\n");
      const before = (await batchRuns(f, ids)).length;
      // The queue sees the move before a worker takes the open half: every entry is back in line, and b goes alone.
      await (await f.controller.unit("merge-queue")).queueStep();
      expect((await Promise.all([b, c, y].map(entry))).map((e) => [e.state, e.batch_id])).toEqual([["checking", null], ["queued", null], ["queued", null]]);
      await f.step();
      await f.step();

      expect(await batchRuns(f, ids)).toHaveLength(before);
      for (const id of [b, c]) {
        expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
        // It passed alone: no longer a suspect.
        expect(await entry(id)).toMatchObject({ state: "merged", suspect_head: null });
      }
      expect(await entry(y)).toMatchObject({ state: "removed" });
      expect(await f.store.getWorkItem(y)).toMatchObject({ stage: "RUNNING", loop_count: 1, merge_sha: null });
    });

    it("a suspect whose branch has a new commit is batched again", async () => {
      const { f, ids, entry } = await split();
      const [, b, c, y] = ids;
      for (const id of [b, c, y]) {
        const branch = (await f.controller.unit("local-merge")).branchOf((await f.store.getWorkItem(id))!);
        const commit = git(f.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "more");
        git(f.repo, "update-ref", `refs/heads/${branch}`, commit);
      }
      f.commitOnMain("moved.md", "main moved\n");
      await (await f.controller.unit("merge-queue")).queueStep();
      const entries = await Promise.all([b, c, y].map(entry));
      expect(entries.map((e) => e.state)).toEqual(["checking", "checking", "checking"]);
      expect(new Set(entries.map((e) => e.batch_id)).size).toBe(1);
    });

    it("a red batch's result handled again after the split changes nothing", async () => {
      const { f, ids, entry } = await split();
      const red = (await f.checkRuns(...ids)).find((r) => (r.input?.merge_check as { branches: string[] }).branches.length === 3)!;
      const before = await Promise.all(ids.map(entry));
      let failed: unknown = null;
      const queue = await f.controller.unit("merge-queue");
      // The decision itself: `checked` guards it and would only log the throw.
      await (queue as unknown as { decideCheck(run: typeof red): Promise<void> }).decideCheck(red).catch((err: unknown) => { failed = err; });
      expect(failed).toBeNull();
      expect(await Promise.all(ids.map(entry))).toEqual(before);
    });
  });
}
