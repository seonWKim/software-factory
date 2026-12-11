import { describe, expect, it } from "vitest";
import { isCovered, pathsOverlap } from "../src/shared/policy.js";
import { gatePathTouched } from "../src/core/improver.js";

// Migration timestamps (design 04-pre-push-gates): a migration or migration test of any timestamp with an allowed
// one's folder, component and slug is covered; the allowed path may write the timestamp as `<stamp>`.
describe("isCovered: a same-slug migration at any timestamp", () => {
  const stamped = ["src/controller/migrations/20261122T1200-controller-new-thing.migration.ts", "tests/20261122T1200-controller-new-thing.test.ts"];
  const placeholder = ["src/controller/migrations/<stamp>-controller-new-thing.migration.ts", "tests/<stamp>-controller-new-thing.test.ts"];

  it("covers the migration and its test at a later or earlier timestamp, whether the allowed path has a stamp or <stamp>", () => {
    for (const allowed of [stamped, placeholder]) {
      expect(isCovered("src/controller/migrations/20261122T1201-controller-new-thing.migration.ts", allowed)).toBe(true);
      expect(isCovered("src/controller/migrations/20261122T1100-controller-new-thing.migration.ts", allowed)).toBe(true);
      expect(isCovered("tests/20261123T0000-controller-new-thing.test.ts", allowed)).toBe(true);
    }
  });

  it("does not cover another slug, another component or folder, a test for a migration, or a file with no allowed migration", () => {
    for (const allowed of [stamped, placeholder]) {
      expect(isCovered("src/controller/migrations/20261122T1201-controller-new-thing-two.migration.ts", allowed)).toBe(false);
      expect(isCovered("src/worker/migrations/20261122T1201-worker-new-thing.migration.ts", allowed)).toBe(false);
      expect(isCovered("src/worker/migrations/20261122T1201-controller-new-thing.migration.ts", allowed)).toBe(false);
      expect(isCovered("tests/20261122T1201-worker-new-thing.test.ts", allowed)).toBe(false);
    }
    expect(isCovered("src/controller/migrations/20261122T1201-controller-new-thing.migration.ts", [placeholder[1]!])).toBe(false);
    expect(isCovered("src/controller/migrations/20261122T1201-controller-new-thing.migration.ts", ["src/shared/policy.ts"])).toBe(false);
  });
});

// Table-list files (design 04-pre-push-gates, 2026-11-25): wi_457bb850, wi_4a16d8f1 and wi_7b97a829 each added a
// table by migration and stopped to ask for the store contract's DOMAIN_TABLES or the drop-legacy RETIRED list.
describe("isCovered: the table-list files follow an allowed migration", () => {
  const lists = ["tests/store-contract.test.ts", "src/state/migrations/20261109T0900-state-drop-legacy-tables.migration.ts"];
  const migration = "src/state/migrations/20261125T1200-state-new-table.migration.ts";

  it("covers every table-list file when an allowed path is a migration, stamped or <stamp>, in any component", () => {
    for (const migration of ["src/controller/migrations/<stamp>-controller-eval-gate.migration.ts", "src/state/migrations/20261125T1200-state-new-table.migration.ts", "src/calendar/migrations/20261125T0900-calendar-local-provider.migration.ts"]) {
      for (const f of lists) expect(isCovered(f, ["src/core/evals.ts", migration]), `${f} with ${migration}`).toBe(true);
    }
  });

  it("does not cover them with no allowed migration, nor for a migration test alone, nor any other file", () => {
    for (const f of lists) {
      expect(isCovered(f, ["src/core/evals.ts", "tests/evals.test.ts"])).toBe(false);
      expect(isCovered(f, ["tests/20261125T1200-controller-eval-gate.test.ts"])).toBe(false);
    }
    expect(isCovered("tests/other-contract.test.ts", ["src/controller/migrations/20261125T1200-controller-eval-gate.migration.ts"])).toBe(false);
  });

  // wi_7e5fbd53 (2026-12-11): it holds no table list, and covering it held 9 migration items on each other.
  it("does not cover tests/state/contract-migrations.test.ts unless an allowed path names it", () => {
    expect(isCovered("tests/state/contract-migrations.test.ts", ["src/core/evals.ts", migration])).toBe(false);
    expect(isCovered("tests/state/contract-migrations.test.ts", [migration, "tests/state/contract-migrations.test.ts"])).toBe(true);
  });
});

// Decided 2026-11-16 (design 04-triage): one rule in isCovered, used by the scope gate and the edit hook, always
// covers the ratchet lists. Their growth is refused by tests/architecture/, and they stay on the gate list.
describe("isCovered: the ratchet lists", () => {
  it("covers each *.json directly in tests/architecture/known-violations/, whatever allowed_paths says", () => {
    for (const f of ["file-budget-core.json", "dependency-direction.json", "unit-purity.json", "new-rule.json"]) {
      expect(isCovered(`tests/architecture/known-violations/${f}`, []), f).toBe(true);
    }
  });

  it("covers no other path", () => {
    for (const p of [
      "tests/architecture/known-violations",
      "tests/architecture/known-violations/",
      "tests/architecture/known-violations/notes.md",
      "tests/architecture/known-violations/sub/x.json",
      "tests/architecture/known-violations/../lib.ts",
      "tests/architecture/lib.ts",
      "tests/architecture/file-budget.test.ts",
      "tests/architecture/known-violations-x/a.json",
      "./tests/architecture/known-violations/file-budget-core.json",
      "src/tests/architecture/known-violations/file-budget-core.json",
      "src/shared/policy.ts",
    ]) {
      expect(isCovered(p, []), p).toBe(false);
    }
    expect(isCovered("src/shared/policy.ts", ["src/"])).toBe(true);
  });

  it("does not make a ratchet list overlap other paths, and leaves it on the gate list", () => {
    const list = "tests/architecture/known-violations/file-budget-core.json";
    expect(pathsOverlap([list], ["src/shared/policy.ts"])).toEqual([]);
    expect(pathsOverlap([list], ["tests/architecture/"])).toEqual([list]);
    expect(gatePathTouched([list])).toBe(list);
  });
});
