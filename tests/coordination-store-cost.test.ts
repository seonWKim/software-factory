import { describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION, pathWeight } from "../src/core/coordination.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { WORKER, item, claim, ok, runOf } from "./helpers/coordination-store.js";
import { BACKENDS, PROJECT_KEY, w1, w2 } from "./helpers/store.js";
describe.each(BACKENDS)("coordination in the store: $name", ({ make }) => {
  describe("cost threshold", () => {
    it("two items at or above max_coordination_cost never run at once: the second claim is refused while the first runs", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: [WORKER], allowed_paths: ["src/worker/"] });
      const b = await item(store, clock, 2, { files_to_change: [WORKER], allowed_paths: ["src/worker/"] });
      const first = (await claim(store, clock))!;
      expect(first.work_item_id).toBe(a);
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await runOf(store, b)).status).toBe("queued");

      // The held run's decision: shared paths with weights, total cost, threshold, holding item.
      const [held] = await store.listClaimDecisions(b);
      expect(held).toMatchObject({
        run_id: (await runOf(store, b)).id,
        decision: "held",
        holder_work_item_id: a,
        holder_ref: "#1",
        holder_kind: "running",
        shared: [{ path: WORKER, weight: 3, conflicts: 0, hotspot: true }],
        cost: 3,
        threshold: 2.5,
        fallback: false,
        approved_by: null,
      });
      // Asking again with the same answer writes no second decision.
      expect(await claim(store, clock, w2)).toBeNull();
      expect(await store.listClaimDecisions(b)).toHaveLength(1);

      await store.completeRun(first.id, first.lease!.token, ok);
      expect(await claim(store, clock, w2)).toMatchObject({ work_item_id: b, kind: "implement" });
    });

    it("two items below max_coordination_cost run in parallel: both claims succeed", async () => {
      const { store, clock } = await make();
      // Two ordinary shared files: 1.0 + 1.0 = 2.0 < 2.5.
      const a = await item(store, clock, 1, { files_to_change: ["lib/a.ts", "lib/b.ts"], allowed_paths: ["lib/"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/a.ts", "lib/b.ts"], allowed_paths: ["lib/"] });
      const [x, y] = [await claim(store, clock, w1), await claim(store, clock, w2)];
      expect(new Set([x?.work_item_id, y?.work_item_id])).toEqual(new Set([a, b]));
      expect(await store.listClaimDecisions(b)).toEqual([]);
    });

    it("two items that each add a numbered migration step, a History line in one topic file and an index line score under 2.5: both claims succeed at once", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, {
        files_to_change: ["migrations/mysql/0025-a.sql", "docs/design/05-coordination.md", "docs/design.md", "lib/a.ts"],
        allowed_paths: ["migrations/mysql/", "docs/design/", "docs/design.md", "lib/a.ts"],
      });
      const b = await item(store, clock, 2, {
        files_to_change: ["migrations/mysql/0025-b.sql", "docs/design/05-coordination.md", "docs/design.md", "lib/b.ts"],
        allowed_paths: ["migrations/mysql/", "docs/design/", "docs/design.md", "lib/b.ts"],
      });
      const [x, y] = [await claim(store, clock, w1), await claim(store, clock, w2)];
      expect(new Set([x?.work_item_id, y?.work_item_id])).toEqual(new Set([a, b]));
      expect(await store.listClaimDecisions(b)).toEqual([]);
    });

    it("two items that both change a file under src/controller/ are still held; the stored decision shows a mechanical path with its weight", async () => {
      const { store, clock } = await make();
      const a = await item(store, clock, 1, { files_to_change: ["src/controller/router/router.ts", "docs/design.md"] });
      const b = await item(store, clock, 2, { files_to_change: ["src/controller/router/router.ts", "docs/design.md"] });
      expect((await claim(store, clock))?.work_item_id).toBe(a);
      expect(await claim(store, clock, w2)).toBeNull();
      const [held] = await store.listClaimDecisions(b);
      expect(held).toMatchObject({ decision: "held", cost: 3.25, threshold: 2.5 });
      expect(held!.shared).toEqual([
        { path: "docs/design.md", weight: 0.25, conflicts: 0, hotspot: false, mechanical: true },
        { path: "src/controller/router/router.ts", weight: 3, conflicts: 0, hotspot: true },
      ]);
    });

    it("the threshold comes from the claim input: 2.0 at a threshold of 2.0 holds", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { files_to_change: ["lib/a.ts", "lib/b.ts"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/a.ts", "lib/b.ts"] });
      const coordination = { ...DEFAULT_COORDINATION, max_cost: 2 };
      expect(await claim(store, clock, w1, coordination)).not.toBeNull();
      expect(await claim(store, clock, w2, coordination)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ cost: 2, threshold: 2 });
    });

    it("two items sharing a hotspot file are serialized; the hotspot weight comes from the settings", async () => {
      const { store, clock } = await make();
      await item(store, clock, 1, { files_to_change: ["SET_UP.md"] });
      const b = await item(store, clock, 2, { files_to_change: ["SET_UP.md"] });
      expect(await claim(store, clock)).not.toBeNull();
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]!.shared).toEqual([{ path: "SET_UP.md", weight: 3, conflicts: 0, hotspot: true }]);

      // The same pair with a lower configured hotspot weight runs side by side.
      const other = await make();
      await item(other.store, other.clock, 1, { files_to_change: ["SET_UP.md"] });
      await item(other.store, other.clock, 2, { files_to_change: ["SET_UP.md"] });
      const coordination = { ...DEFAULT_COORDINATION, hotspot_weight: 2 };
      expect(await claim(other.store, other.clock, w1, coordination)).not.toBeNull();
      expect(await claim(other.store, other.clock, w2, coordination)).not.toBeNull();
    });

    it("recorded conflicts raise a file's weight: 1.0 with none, 1.0 after one, 2.0 after two; an event counts once", async () => {
      const { store } = await make();
      const weight = async () => pathWeight("lib/x.ts", await store.conflictCounts(PROJECT_KEY), DEFAULT_COORDINATION).weight;
      expect(await weight()).toBe(1);
      expect(await store.recordConflicts({ project: PROJECT_KEY, paths: ["lib/x.ts", "lib/y.ts"], event_key: "wi_a:sha1" })).toBe(2);
      expect(await weight()).toBe(1);
      // The same event again (an update run and its resolve on one base merge) adds nothing.
      expect(await store.recordConflicts({ project: PROJECT_KEY, paths: ["lib/x.ts"], event_key: "wi_a:sha1" })).toBe(0);
      expect(await weight()).toBe(1);
      expect(await store.recordConflicts({ project: PROJECT_KEY, paths: ["lib/x.ts"], event_key: "wi_b:sha2" })).toBe(1);
      expect(await weight()).toBe(2);
      expect(await store.conflictCounts(PROJECT_KEY)).toEqual(new Map([["lib/x.ts", 2], ["lib/y.ts", 1]]));
    });

    it("a file with three recorded conflicts (2.5) alone holds the second item", async () => {
      const { store, clock } = await make();
      for (const k of ["e1", "e2", "e3"]) await store.recordConflicts({ project: PROJECT_KEY, paths: ["lib/x.ts"], event_key: k });
      await item(store, clock, 1, { files_to_change: ["lib/x.ts"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/x.ts"] });
      expect(await claim(store, clock)).not.toBeNull();
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ cost: 2.5, shared: [{ path: "lib/x.ts", weight: 2.5, conflicts: 3 }] });
    });
  });

  describe("conflict window (conflict_window_days)", () => {
    const DAY = 24 * 60 * 60_000;
    const record = async (store: FactoryStore, path: string, keys: string[]) => {
      for (const k of keys) await store.recordConflicts({ project: PROJECT_KEY, paths: [path], event_key: k });
    };

    it("conflicts all older than the window give no learned weight: an ordinary file weighs 1.0 and two items run side by side", async () => {
      const { store, clock } = await make();
      await record(store, "lib/x.ts", ["e1", "e2", "e3", "e4", "e5", "e6"]);
      clock.advance(3 * DAY + 1);
      const a = await item(store, clock, 1, { files_to_change: ["lib/x.ts"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/x.ts"] });
      const [x, y] = [await claim(store, clock, w1), await claim(store, clock, w2)];
      expect(new Set([x?.work_item_id, y?.work_item_id])).toEqual(new Set([a, b]));
      expect(await store.listClaimDecisions(b)).toEqual([]);
      // The rows stay: read without a window they all still count.
      expect((await store.conflictCounts(PROJECT_KEY)).get("lib/x.ts")).toBe(6);
    });

    it("a hotspot whose conflicts are all old weighs the hotspot weight and still holds the same-file overlap", async () => {
      const { store, clock } = await make();
      await record(store, WORKER, ["e1", "e2", "e3", "e4", "e5", "e6"]);
      clock.advance(3 * DAY + 1);
      await item(store, clock, 1, { files_to_change: [WORKER] });
      const b = await item(store, clock, 2, { files_to_change: [WORKER] });
      expect(await claim(store, clock)).not.toBeNull();
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({
        decision: "held", cost: 3, shared: [{ path: WORKER, weight: 3, conflicts: 0, hotspot: true }],
      });
    });

    it("three recent conflicts inside the window still hold a same-file overlap; old ones beside them are not counted", async () => {
      const { store, clock } = await make();
      await record(store, "lib/x.ts", ["old1", "old2", "old3", "old4"]);
      clock.advance(2 * DAY);
      await record(store, "lib/x.ts", ["new1", "new2", "new3"]);
      clock.advance(2 * DAY); // the old four are 4 days old, the new three 2 days old
      await item(store, clock, 1, { files_to_change: ["lib/x.ts"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/x.ts"] });
      expect(await claim(store, clock)).not.toBeNull();
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ cost: 2.5, shared: [{ path: "lib/x.ts", weight: 2.5, conflicts: 3 }] });
    });

    it("two recent conflicts raise the weight to 2.0 as before; the window comes from the claim's settings", async () => {
      const { store, clock } = await make();
      await record(store, "lib/x.ts", ["e1", "e2"]);
      clock.advance(DAY);
      await item(store, clock, 1, { files_to_change: ["lib/x.ts", "lib/y.ts"] });
      const b = await item(store, clock, 2, { files_to_change: ["lib/x.ts", "lib/y.ts"] });
      // 2.0 + 1.0 = 3.0 holds under the default 3-day window.
      expect(await claim(store, clock)).not.toBeNull();
      expect(await claim(store, clock, w2)).toBeNull();
      expect((await store.listClaimDecisions(b))[0]).toMatchObject({ cost: 3, shared: [{ path: "lib/x.ts", weight: 2, conflicts: 2 }, { path: "lib/y.ts", weight: 1 }] });
      // A one-day window no longer counts them (a day and the item set-up time have passed): 2.0 runs.
      const coordination = { ...DEFAULT_COORDINATION, conflict_window_days: 1 };
      expect(await claim(store, clock, w2, coordination)).toMatchObject({ work_item_id: b });
    });

    it("conflictCounts with since counts only rows at or after it; rows before stay in the table", async () => {
      const { store, clock } = await make();
      await record(store, "lib/x.ts", ["e1"]);
      clock.advance(DAY);
      const since = clock.now().toISOString() as never;
      await record(store, "lib/x.ts", ["e2"]);
      await record(store, "lib/y.ts", ["e3"]);
      expect(await store.conflictCounts(PROJECT_KEY, since)).toEqual(new Map([["lib/x.ts", 1], ["lib/y.ts", 1]]));
      expect(await store.conflictCounts(PROJECT_KEY)).toEqual(new Map([["lib/x.ts", 2], ["lib/y.ts", 1]]));
    });
  });
});
