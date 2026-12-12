import { describe, expect, it } from "vitest";
import { migrationClashes } from "../src/controller/actors/merge-queue/merge-queue.clash.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { BACKENDS } from "./helpers/store.js";
import { batchRuns, factory, landed } from "./helpers/merge-queue-batch-fixture.js";

// The merge queue's migration clash check (design 10-event-driven, 2026-12-12): an entry whose new migration has a
// timestamp main or an entry ahead already uses leaves before any check runs, with the reason and the next free
// minute; the others are checked and land. On 2026-12-12 one such clash failed every batch for two hours.

const FOLDER = "src/state/migrations/";
const mig = (stamp: string, slug: string) => `${FOLDER}${stamp}-state-${slug}.migration.ts`;
const entry = (n: number, changed: string[], waiting = true) => ({ entry_id: `e${n}`, work_item_id: `wi_${n}`, waiting, changed });
const left = (c: { entry_id: string }[]) => c.map((x) => x.entry_id);

describe("migrationClashes", () => {
  it("names the file, main's file and the next minute neither main nor a waiting entry uses", () => {
    const main = [mig("20261212T1000", "screenshot"), mig("20261212T1001", "other")];
    const clashes = migrationClashes([entry(1, [mig("20261212T1000", "progress")]), entry(2, [mig("20261212T1002", "later")])], main, "main");
    expect(left(clashes)).toEqual(["e1"]);
    expect(clashes[0]!.reason).toContain(`\`${mig("20261212T1000", "progress")}\` uses the timestamp 20261212T1000, which \`${mig("20261212T1000", "screenshot")}\` on \`main\` already uses`);
    expect(clashes[0]!.reason).toContain("to 20261212T1003 (the next free minute)");
  });

  it("is no clash: an edit of main's file, a rename of it in the same branch, the same path in two entries", () => {
    const main = [mig("20261212T1000", "a")];
    expect(migrationClashes([entry(1, [mig("20261212T1000", "a")])], main, "main")).toEqual([]);
    expect(migrationClashes([entry(1, [mig("20261212T1000", "a"), mig("20261212T1000", "b")])], main, "main")).toEqual([]);
    expect(migrationClashes([entry(1, [mig("20261212T1100", "c")]), entry(2, [mig("20261212T1100", "c")])], main, "main")).toEqual([]);
  });

  it("an entry that leaves holds none of its timestamps; one being checked keeps its own and never leaves", () => {
    const main = [mig("20261212T1000", "a")];
    const gone = [entry(1, [mig("20261212T1000", "b"), mig("20261212T1100", "b2")]), entry(2, [mig("20261212T1100", "c")])];
    expect(left(migrationClashes(gone, main, "main"))).toEqual(["e1"]);
    const checking = [entry(1, [mig("20261212T1100", "b")], false), entry(2, [mig("20261212T1100", "c")])];
    expect(left(migrationClashes(checking, main, "main"))).toEqual(["e2"]);
    expect(migrationClashes([entry(1, [mig("20261212T1000", "b")], false)], main, "main")).toEqual([]);
  });
});

for (const backend of BACKENDS) {
  describe(`merge queue migration clash (${backend.name})`, { timeout: 180_000 }, () => {
    it("an item whose timestamp is already on main leaves before any check; the others land", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], [mig("20261212T1000", "progress"), "export {};\n"], ["c.yml", "c\n"], ["d.yml", "d\n"]], [FOLDER]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      f.commitOnMain(mig("20261212T1000", "screenshot"), "export {};\n");
      await f.mergeAll([a, b, c, d]);

      // No check ever held b: its own runs have none, and the batch is c and d alone, checked once.
      expect(await f.checkRuns(b)).toEqual([]);
      expect(await batchRuns(f, [a, b, c, d])).toEqual([{ branches: 2, result: "green" }]);
      for (const id of [a, c, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      const [e] = await f.entriesOf(b);
      expect(e).toMatchObject({ state: "removed" });
      expect(e!.reason).toContain(mig("20261212T1000", "screenshot"));
      expect(await f.store.getWorkItem(b)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending", loop_count: 0 });
    });

    it("two waiting items with one timestamp: the first lands, the second goes back with a message that names the clash", async () => {
      const first = mig("20261212T1000", "one");
      const second = mig("20261212T1000", "two");
      const f = await factory(backend, [["a.yml", "a\n"], [first, "export {};\n"], [second, "export {};\n"], ["d.yml", "d\n"]], [FOLDER]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      await f.mergeAll([a, b, c, d]);

      for (const id of [a, b, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      expect(landed(f.repo)).toHaveLength(3);
      expect(await f.checkRuns(c)).toEqual([]);
      expect(await f.store.getWorkItem(c)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
      const said = (await f.store.listItemMessages(c)).filter((m) => m.marker.startsWith("<!-- factory:refused:")).map((m) => m.body);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`which \`${first}\` of ${b}, ahead of it in the merge queue, already uses`);
      expect(said[0]).toContain("to 20261212T1001 (the next free minute)");
    });

    it("a branch whose changed files cannot be read stays in the queue and is checked", async () => {
      const read = NoOpSandbox.prototype.localChangedFiles;
      NoOpSandbox.prototype.localChangedFiles = () => Promise.reject(new Error("git failed"));
      try {
        const f = await factory(backend, [["a.yml", "a\n"]]);
        const a = await f.toMergePending("a");
        await f.mergeAll([a]);
        expect(await f.store.getWorkItem(a)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      } finally {
        NoOpSandbox.prototype.localChangedFiles = read;
      }
    });
  });
}
