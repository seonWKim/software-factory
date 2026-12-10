import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commandPhase, phaseLabel } from "../src/shared/commands.js";
import { DEFAULT_COORDINATION, DEFAULT_HOTSPOTS, DEFAULT_MECHANICAL, type Holder, aheadOf, claimDecision, coordinationCost, holdsOn, learnedWeight, parseDependsOn, pathWeight, TEST_COST_CAP, TEST_WEIGHT, UNCLAIMED_INDEXES } from "../src/core/coordination.js"; import { dependencyReason, dependencyVerdict, findCycle, holdReason } from "../src/shared/stores/coordination.js";
import { pathsOverlap } from "../src/shared/policy.js";
import { statusOf } from "../src/shared/status-label.js";

const S = DEFAULT_COORDINATION;
const none = new Map<string, number>();

describe("coordination cost (design §5, 2026-11-03)", () => {
  it("a shared file weighs 1.0; from two recorded conflicts 1.0 + 0.5 per conflict, at most 4.0", () => {
    expect([0, 1, 2, 3, 4, 6, 10].map(learnedWeight)).toEqual([1, 1, 2, 2.5, 3, 4, 4]);
    const w = (n: number) => pathWeight("lib/x.ts", new Map(n ? [["lib/x.ts", n]] : []), S).weight;
    // Before, after one and after two recorded conflicts.
    expect([w(0), w(1), w(2)]).toEqual([1, 1, 2]);
  });

  it("a hotspot has the fixed configured weight; a learned weight above it wins", () => {
    expect(pathWeight("SET_UP.md", none, S)).toEqual({ path: "SET_UP.md", weight: 3, conflicts: 0, hotspot: true });
    expect(pathWeight("SET_UP.md", new Map([["SET_UP.md", 6]]), S).weight).toBe(4);
    expect(pathWeight("SET_UP.md", none, { ...S, hotspot_weight: 5 }).weight).toBe(5);
    // A folder that holds a hotspot counts as one; so does a file under a hotspot folder.
    expect(pathWeight("src/impl/store/", none, S).hotspot).toBe(true);
    expect(pathWeight("src/controller/router/router.ts", none, S).hotspot).toBe(true);
    expect(pathWeight("gen/a.ts", none, { ...S, hotspots: ["gen/"] }).hotspot).toBe(true);
  });

  it("every default hotspot and mechanical path names a file or folder that exists, so a move cannot leave one matching nothing", () => {
    for (const p of [...DEFAULT_HOTSPOTS, ...DEFAULT_MECHANICAL]) expect(existsSync(p), p).toBe(true);
  });

  it("shared paths are a pure prefix match; the more specific path is the shared one", () => {
    expect(pathsOverlap(["src/", "docs/a.md"], ["src/core/x.ts", "docs/a.md", "tests/"])).toEqual(["docs/a.md", "src/core/x.ts"]);
    expect(pathsOverlap(["src/core/"], ["src/"])).toEqual(["src/core/"]);
    expect(pathsOverlap(["src/a.ts"], ["src/ab.ts", "src/a"])).toEqual([]);
  });

  // The ratchet lists are always writable by the scope rule (design 04-triage, 2026-11-16), but that must not
  // make them overlap every path: coordination uses the pure prefix test.
  it("a ratchet list shares no path, hotspot or mechanical weight with an unrelated path", () => {
    const list = "tests/architecture/known-violations/file-budget-core.json";
    expect(pathsOverlap([list], ["src/x.ts"])).toEqual([]);
    expect(pathsOverlap(["src/x.ts"], [list])).toEqual([]);
    expect(coordinationCost([list], ["src/x.ts"], none, S).cost).toBe(0);
    expect(pathWeight("src/x.ts", none, { ...S, hotspots: [list], mechanical: [list] })).toMatchObject({ weight: 1, hotspot: false });
    expect(pathsOverlap([list], [list])).toEqual([list]);
  });

  it("two ordinary shared files cost 2.0 (parallel at 2.5); a hotspot costs 3.0 (held)", () => {
    expect(coordinationCost(["lib/a.ts", "lib/b.ts"], ["lib/"], none, S).cost).toBe(2);
    expect(coordinationCost(["SET_UP.md"], ["SET_UP.md"], none, S).cost).toBe(3);
    const holder = (kind: Holder["kind"], files: string[], id = "wi_b"): Holder =>
      ({ work_item_id: id, project: "p", ref: "#2", kind, files, fallback: false });
    const cand = { work_item_id: "wi_a", project: "p", files: ["lib/a.ts", "lib/b.ts", "SET_UP.md"] };
    expect(holdsOn(cand, [holder("running", ["lib/"])], none, S)).toEqual([]);
    expect(holdsOn(cand, [holder("pr", ["SET_UP.md"])], none, S).map((h) => h.cost)).toEqual([3]);
    // Not the item itself, not another project.
    expect(holdsOn(cand, [holder("pr", ["SET_UP.md"], "wi_a")], none, S)).toEqual([]);
    expect(holdsOn(cand, [{ ...holder("pr", ["SET_UP.md"]), project: "q" }], none, S)).toEqual([]);
  });

  it("the deadlock rule: held only by waiting runs is claimed; any running item or PR holds", () => {
    const h = (kind: Holder["kind"]) => ({ holder: { work_item_id: "x", project: "p", ref: "#1", kind, files: [], fallback: false }, shared: [], cost: 3 });
    expect(claimDecision([])).toBe("free");
    expect(claimDecision([h("waiting"), h("waiting")])).toBe("deadlock");
    expect(claimDecision([h("waiting"), h("pr")])).toBe("held");
    expect(claimDecision([h("running")])).toBe("held");
  });

  it("oldest held first: an older waiting run that is held holds like a running item, and ranks before other waiting runs", () => {
    const h = (kind: Holder["kind"], held?: boolean) =>
      ({ holder: { work_item_id: "x", project: "p", ref: "#1", kind, files: [], fallback: false, ...(held === undefined ? {} : { held }) }, shared: [], cost: 3 });
    expect(claimDecision([h("waiting", false), h("waiting")])).toBe("deadlock");
    expect(claimDecision([h("waiting"), h("waiting", true)])).toBe("held");
    const holder = (id: string, held: boolean): Holder => ({ work_item_id: id, project: "p", ref: id, kind: "waiting", files: ["SET_UP.md"], fallback: false, held });
    const holds = holdsOn({ work_item_id: "wi_a", project: "p", files: ["SET_UP.md"] }, [holder("wi_free", false), holder("wi_held", true)], none, S);
    expect(holds.map((x) => x.holder.work_item_id)).toEqual(["wi_held", "wi_free"]);
  });

  it("aheadOf: a running item or PR holds a held run only when it started before the hold began or was queued before the run", () => {
    const t = (m: number) => new Date(Date.UTC(2026, 10, 22, 0, m)).toISOString() as never;
    const holder = (kind: Holder["kind"], queued: number | null, started: number | null): Holder =>
      ({ work_item_id: "wi_b", project: "p", ref: "#2", kind, files: [], fallback: false, queued: queued === null ? null : t(queued), started: started === null ? null : t(started) });
    const holdStart = t(10), queued = t(5);
    expect(aheadOf(holder("running", 1, 2), holdStart, queued)).toBe(true); // started before the hold
    expect(aheadOf(holder("running", 8, 10), holdStart, queued)).toBe(false); // started at the hold start, queued after the run
    expect(aheadOf(holder("pr", 8, 30), holdStart, queued)).toBe(false);
    expect(aheadOf(holder("running", 1, 30), holdStart, queued)).toBe(true); // queued ahead of the run: the run waits for it
    expect(aheadOf(holder("pr", null, null), holdStart, queued)).toBe(true); // no recorded run: started before any hold
    expect(aheadOf(holder("waiting", 8, null), holdStart, queued)).toBe(true); // the claim order rules waiting runs
  });

  it("running and PR holds come before waiting ones whatever the cost, so the first hold is the one that decides", () => {
    const holder = (kind: Holder["kind"], files: string[], id: string): Holder =>
      ({ work_item_id: id, project: "p", ref: id, kind, files, fallback: false });
    const cand = { work_item_id: "wi_a", project: "p", files: ["SET_UP.md", "src/worker/runner.ts", "lib/a.ts"] };
    const holds = holdsOn(cand, [
      holder("waiting", ["SET_UP.md", "src/worker/runner.ts", "lib/a.ts"], "wi_queued"), // 7.0
      holder("pr", ["SET_UP.md"], "wi_pr"), // 3.0
      holder("running", ["SET_UP.md", "lib/a.ts"], "wi_running"), // 4.0
    ], none, S);
    expect(holds.map((h) => [h.holder.work_item_id, h.cost])).toEqual([["wi_running", 4], ["wi_pr", 3], ["wi_queued", 7]]);
    expect(claimDecision(holds)).toBe("held");
  });

  it("the hold reason the comment and the dashboard show", () => {
    const shared = [pathWeight("src/worker/runner.ts", new Map([["src/worker/runner.ts", 6]]), S)];
    expect(holdReason({ holder_ref: "#92", shared, cost: 4, threshold: 2.5, fallback: false })).toBe(
      "waiting for #92 to merge: both change src/worker/runner.ts (conflicted 6 times), cost 4.0 > 2.5",
    );
    const two = [pathWeight("SET_UP.md", none, S), pathWeight("lib/a.ts", new Map([["lib/a.ts", 1]]), S), pathWeight("lib/b.ts", none, S)];
    expect(holdReason({ holder_ref: "#7", shared: two, cost: 5, threshold: 2.5, fallback: true })).toBe(
      "waiting for #7 to merge: both change SET_UP.md (hotspot), lib/a.ts (conflicted once) and lib/b.ts, cost 5.0 > 2.5" +
        " (#7 is a PR opened before PR file lists were stored, so its allowed paths were used)",
    );
    expect(holdReason({ holder_ref: "#7", shared: [pathWeight("lib/x.ts", new Map([["lib/x.ts", 3]]), S)], cost: 2.5, threshold: 2.5, fallback: false }))
      .toBe("waiting for #7 to merge: both change lib/x.ts (conflicted 3 times), cost 2.5 ≥ 2.5");
  });
});

describe("test paths (design §5, decided 2026-12-06)", () => {
  const holder = (files: string[]): Holder => ({ work_item_id: "wi_b", project: "p", ref: "#2", kind: "running", files, fallback: false });
  const cand = (files: string[]) => ({ work_item_id: "wi_a", project: "p", files });

  it("a shared path under tests/ weighs TEST_WEIGHT; learned and hotspot weights stay on top", () => {
    expect(TEST_WEIGHT).toBe(0.1);
    expect(pathWeight("tests/x.test.ts", none, S)).toEqual({ path: "tests/x.test.ts", weight: TEST_WEIGHT, conflicts: 0, hotspot: false });
    expect(pathWeight("tests/x.test.ts", new Map([["tests/x.test.ts", 1]]), S).weight).toBe(TEST_WEIGHT);
    expect(pathWeight("tests/x.test.ts", new Map([["tests/x.test.ts", 2]]), S).weight).toBe(learnedWeight(2));
    expect(pathWeight("tests/x.test.ts", none, { ...S, hotspots: ["tests/x.test.ts"] })).toMatchObject({ weight: S.hotspot_weight, hotspot: true });
    // Source and mechanical paths keep their weights.
    expect(pathWeight("src/core/x.ts", none, S).weight).toBe(1);
    expect(pathWeight("docs/design.md", none, S).weight).toBe(S.mechanical_weight);
  });

  it("shared test files cost at most TEST_COST_CAP in total, so two runs sharing only tests both start", () => {
    const tests = Array.from({ length: 225 }, (_, i) => `tests/t${i}.test.ts`);
    const { cost, shared } = coordinationCost(tests, tests, none, S);
    expect(shared.every((p) => p.weight === TEST_WEIGHT)).toBe(true);
    expect(cost).toBe(TEST_COST_CAP);
    expect(cost).toBeLessThan(S.max_cost);
    expect(coordinationCost(tests.slice(0, 3), tests.slice(0, 3), none, S).cost).toBe(0.3);
    expect(holdsOn(cand(tests), [holder(tests)], none, S)).toEqual([]);
    // The cap covers plain test paths only: a learned test path counts in full.
    const learned = new Map([["tests/t0.test.ts", 3]]);
    expect(coordinationCost(tests, tests, learned, S).cost).toBe(learnedWeight(3) + TEST_COST_CAP);
  });

  it("a run sharing a source file and tests still holds under the current threshold", () => {
    const files = ["src/core/x.ts", "src/core/y.ts", "tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts", "tests/e.test.ts"];
    expect(holdsOn(cand(files), [holder(files)], none, S).map((h) => h.cost)).toEqual([2.5]);
    expect(holdsOn(cand(["SET_UP.md"]), [holder(["SET_UP.md"])], none, S).map((h) => h.cost)).toEqual([3]);
  });
});

describe("mechanical paths (design §5, issue #297)", () => {
  const holder = (files: string[]): Holder => ({ work_item_id: "wi_b", project: "p", ref: "#2", kind: "running", files, fallback: false });
  /** The defaults plus a step folder this test sets itself, so the check does not depend on a default folder. */
  const STEPS = { ...S, mechanical: [...S.mechanical, "db/steps/"] };

  it("a mechanical path is never a hotspot, even when hotspot_paths lists it, and weighs mechanical_weight", () => {
    // docs/design.md is mechanical, so a hotspot entry for it would do nothing: neither the defaults nor the checked-in config list it.
    expect(S.hotspots).not.toContain("docs/design.md");
    const config = JSON.parse(readFileSync("factory.config.json", "utf8")) as { hotspot_paths?: string[] };
    expect(config.hotspot_paths ?? []).not.toContain("docs/design.md");
    expect(pathWeight("docs/design.md", none, { ...S, hotspots: [...S.hotspots, "docs/design.md"] }).hotspot).toBe(false);
    expect(pathWeight("docs/design.md", none, S)).toEqual({ path: "docs/design.md", weight: 0.25, conflicts: 0, hotspot: false, mechanical: true });
    // A file under a mechanical folder too; a folder that only holds mechanical files is not one.
    expect(pathWeight("db/steps/0025-x.sql", none, STEPS)).toMatchObject({ weight: 0.25, mechanical: true });
    expect(pathWeight("docs/", none, S).mechanical).toBeUndefined();
    expect(pathWeight("docs/design/05-coordination.md", none, { ...S, mechanical_weight: 0.5 }).weight).toBe(0.5);
    // Listed in both: still mechanical.
    expect(pathWeight("lib/gen.ts", none, { ...S, hotspots: ["lib/gen.ts"], mechanical: ["lib/"] })).toMatchObject({ hotspot: false, weight: 0.25 });
  });

  it("a learned weight above mechanical_weight wins; one recorded conflict does not lift it", () => {
    const w = (n: number) => pathWeight("docs/design.md", new Map([["docs/design.md", n]]), S).weight;
    expect([w(1), w(2), w(3), w(10)]).toEqual([0.25, 2, 2.5, 4]);
  });

  it("a step file, a History line and an index line each: 0.5, so the two run side by side", () => {
    const a = ["db/steps/0025-a.sql", "docs/design/05-coordination.md", "docs/design.md", "lib/a.ts"];
    const b = ["db/steps/0025-b.sql", "docs/design/05-coordination.md", "docs/design.md", "lib/b.ts"];
    expect(coordinationCost(a, b, none, STEPS).cost).toBe(0.5);
    expect(claimDecision(holdsOn({ work_item_id: "wi_a", project: "p", files: a }, [holder(b)], none, STEPS))).toBe("free");
  });

  it("two items that both change src/controller/router/router.ts are still held", () => {
    const holds = holdsOn({ work_item_id: "wi_a", project: "p", files: ["src/controller/router/router.ts", "docs/design.md"] }, [holder(["src/controller/router/router.ts", "docs/design.md"])], none, S);
    expect(holds.map((h) => h.cost)).toEqual([3.25]);
    expect(claimDecision(holds)).toBe("held");
  });

  it("a queued run sharing only docs/design/ files with a running item is not held under the default settings", () => {
    const docs = ["docs/design.md", "docs/design/09-dashboard-system.md", "docs/design/09-dashboard-item.md", "docs/design/09-dashboard-app.md", "docs/design/history/09-dashboard-app.md"];
    const holds = holdsOn({ work_item_id: "wi_a", project: "p", files: docs }, [holder(docs)], none, S);
    expect(claimDecision(holds)).toBe("free");
  });

  it("a run held by a shared hotspot is claimed once the hotspot is no longer listed, with the same stored state", () => {
    const files = ["lib/hot.ts", "lib/a.ts"];
    const me = { work_item_id: "wi_a", project: "p", files };
    const running = [holder(["lib/hot.ts", "lib/b.ts"])];
    // Same holders and learned weights in both calls: only the setting changes.
    expect(claimDecision(holdsOn(me, running, none, { ...S, hotspots: ["lib/hot.ts"] }))).toBe("held");
    expect(claimDecision(holdsOn(me, running, none, { ...S, hotspots: [] }))).toBe("free");
  });

  it("the hold reason names each mechanical path with its weight", () => {
    const shared = [pathWeight("docs/design.md", none, S), pathWeight("src/controller/router/router.ts", none, S)];
    expect(holdReason({ holder_ref: "#92", shared, cost: 3.25, threshold: 2.5, fallback: false })).toBe(
      "waiting for #92 to merge: both change docs/design.md (mechanical, 0.25) and src/controller/router/router.ts (hotspot), cost 3.25 > 2.5",
    );
    const learned = pathWeight("docs/design.md", new Map([["docs/design.md", 3]]), S);
    expect(holdReason({ holder_ref: "#9", shared: [learned], cost: 2.5, threshold: 2.5, fallback: false })).toBe(
      "waiting for #9 to merge: both change docs/design.md (mechanical, 2.5, conflicted 3 times), cost 2.5 ≥ 2.5",
    );
  });
});

// The design index and the generated i18n barrel are claimed only by a run whose files_to_change names them
// (design 05-dependencies, 2026-11-20).
describe("shared index files a run does not name", () => {
  const holder = (files: string[]): Holder => ({ work_item_id: "wi_b", project: "p", ref: "#2", kind: "running", files, fallback: false });
  const page = (area: string) => [`web/src/views/${area}.tsx`, `web/src/i18n/en/${area}.ts`];

  it("lists the design index and the catalog barrel", () => {
    expect(UNCLAIMED_INDEXES).toContain("docs/design.md");
    expect(UNCLAIMED_INDEXES).toContain("web/src/i18n/en.ts");
  });

  it("ignores either one when only a folder of the run covers it", () => {
    const other = ["web/src/i18n/en.ts", "docs/design.md", "lib/b.ts"];
    expect(coordinationCost(["web/src/i18n/", "docs/", "lib/a.ts"], other, none, S)).toEqual({ shared: [], cost: 0 });
    expect(coordinationCost(other, ["web/src/i18n/", "docs/", "lib/a.ts"], none, S)).toEqual({ shared: [], cost: 0 });
  });

  it("a run that names either one still conflicts on it", () => {
    const heavy = new Map([["web/src/i18n/en.ts", 6], ["docs/design.md", 6]]);
    const a = [...page("tasks"), "web/src/i18n/en.ts", "docs/design.md"];
    const b = [...page("rules"), "web/src/i18n/en.ts", "docs/design.md"];
    const { shared, cost } = coordinationCost(a, b, heavy, S);
    expect(shared.map((p) => p.path)).toEqual(["docs/design.md", "web/src/i18n/en.ts"]);
    expect(cost).toBe(8);
    expect(claimDecision(holdsOn({ work_item_id: "wi_a", project: "p", files: a }, [holder(b)], heavy, S))).toBe("held");
  });

  it("two items that each change a different page's text run at the same time", () => {
    const heavy = new Map([["web/src/i18n/en.ts", 6], ["docs/design.md", 6]]);
    expect(claimDecision(holdsOn({ work_item_id: "wi_a", project: "p", files: page("tasks") }, [holder(page("rules"))], heavy, S))).toBe("free");
  });
});

describe("dependencies (design §5, 2026-11-03)", () => {
  it("parses Depends on lines: bare #N completed with the repo, other repos kept, each once", () => {
    const text = "Intro mentions #5 but no line.\nDepends on: #12, #13\n- depends on other/repo#4 and #12\nDepends on nothing\n";
    expect(parseDependsOn(text, "o/r")).toEqual(["o/r#12", "o/r#13", "other/repo#4"]);
    expect(parseDependsOn("Depends on #0", "o/r")).toEqual([]);
  });

  it("finds a cycle through the item, and none without one", () => {
    const graph = new Map([["o/r#1", ["o/r#2"]], ["o/r#2", ["o/r#3"]], ["o/r#3", ["o/r#1"]], ["o/r#4", ["o/r#1"]]]);
    expect(findCycle("o/r#1", graph)).toEqual(["o/r#1", "o/r#2", "o/r#3", "o/r#1"]);
    expect(findCycle("o/r#4", graph)).toBeNull();
  });

  it("a verdict: cycle first, then a dependency closed unmerged, then open ones", () => {
    const g = new Map<string, string[]>();
    expect(dependencyVerdict("o/r#1", [], g)).toEqual({ kind: "clear" });
    expect(dependencyVerdict("o/r#1", [{ depends_on: "o/r#2", state: "merged" }], g)).toEqual({ kind: "clear" });
    expect(dependencyVerdict("o/r#1", [{ depends_on: "o/r#2", state: "open" }, { depends_on: "o/r#3", state: "open" }], g))
      .toEqual({ kind: "wait", open: ["o/r#2", "o/r#3"] });
    expect(dependencyVerdict("o/r#1", [{ depends_on: "o/r#2", state: "open" }, { depends_on: "o/r#3", state: "closed_unmerged" }], g))
      .toEqual({ kind: "closed", dependency: "o/r#3" });
    const cyc = new Map([["o/r#1", ["o/r#2"]], ["o/r#2", ["o/r#1"]]]);
    expect(dependencyVerdict("o/r#1", [{ depends_on: "o/r#2", state: "closed_unmerged" }], cyc).kind).toBe("cycle");
    expect(dependencyReason(["o/r#92"], "o/r#1")).toBe("waiting for #92 to merge");
    expect(dependencyReason(["o/r#92", "x/y#3"], "o/r#1")).toBe("waiting for #92 and x/y#3 to merge");
  });
});

describe("status label and command phase of a hold", () => {
  it("a dependency hold and a cost hold show as implementing, never needs human", () => {
    const dep = { stage: "RUNNING" as const, blocked_on: "dependency" as const, blocked_reason: "waiting for #92 to merge", close_reason: null };
    expect(statusOf(dep)).toBe("implementing");
    // A cost hold keeps blocked_on none: its reason is in the claim decision and the comment.
    expect(statusOf({ stage: "RUNNING", blocked_on: "none", blocked_reason: null, close_reason: null })).toBe("implementing");
    // A dependency closed unmerged or a cycle does need a human.
    expect(statusOf({ ...dep, blocked_on: "human", blocked_reason: "dependency_closed:#92" })).toBe("needs_human");
  });

  it("a dependency hold has its own phase, named in words", () => {
    const phase = commandPhase({ stage: "RUNNING", blocked_on: "dependency", blocked_reason: "waiting for #92 to merge", change_ref: null });
    expect(phase).toBe("dependency_hold");
    expect(phaseLabel(phase)).toBe("waiting for a dependency to merge");
  });
});
