import { describe, expect, it } from "vitest";
import { applyCompanions, refusedCompanion } from "../src/core/companions.js";
import { parseTriage } from "../src/shared/outputs.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { allowedAfter, answer, kindNote } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

describe("built-in companion rules", () => {
  it("a migration under src/<owner>/migrations/ adds its owner's table-docs file, naming the migration", () => {
    const migration = "src/worker/migrations/20261120T1000-worker-x.migration.ts";
    const { paths, added } = allowedAfter([migration]);
    expect(paths).toContain("src/worker/table-docs.ts");
    expect(added).toContainEqual({ path: "src/worker/table-docs.ts", because: migration });
  });

  it("a controller migration does not add src/controller/table-docs.ts: a gate path is refused, with nothing added in its place", () => {
    const migration = "src/controller/migrations/20261120T1000-x.migration.ts";
    expect(refusedCompanion("src/controller/table-docs.ts", [])).toBe(true);
    const { paths, added } = allowedAfter([migration]);
    expect(paths).not.toContain("src/controller/table-docs.ts");
    expect(added.filter((a) => a.path.includes("table-docs"))).toEqual([]);
    // Only the covering-test rule's, the schema snapshot rule's and the store rule's paths are added for it.
    expect(added.filter((a) => a.because === migration)).toEqual([
      { path: "tests/20261120T1000-x.test.ts", because: migration },
      { path: "schema/sqlite/controller.sql", because: migration },
      { path: "src/interfaces/factory-store.ts", because: migration },
      { path: "src/impl/store/sql/", because: migration },
    ]);
  });

  it("the migrations folder itself, named for a new migration, adds its owner's table-docs file", () => {
    expect(allowedAfter(["src/worker/migrations/"]).added).toContainEqual({ path: "src/worker/table-docs.ts", because: "src/worker/migrations/" });
  });

  it("a file that is not a .ts file directly under src/<owner>/migrations/ adds no table-docs file", () => {
    for (const file of ["src/worker/x.ts", "docs/x.md", "src/worker/migrations/x.sql", "src/worker/migrations/sub/x.ts", "src/migrations/x.ts", "tests/worker/migrations/x.ts"]) {
      expect(allowedAfter([file]).added.filter((a) => a.path.includes("table-docs"))).toEqual([]);
    }
  });

  it("the spec lists a rule-added table-docs file with the migration that caused it", () => {
    const migration = "src/worker/migrations/20261120T1000-worker-x.migration.ts";
    const out = applyCompanions(answer({ allowed_paths: [migration], files_to_change: [migration] }), [], []);
    const spec = parseTriage(out.answer);
    if (!spec.ok) throw new Error("parse");
    expect(renderSpec(spec.value, 2, { added: out.added })).toContain(`- \`src/worker/table-docs.ts\`: added because the spec names \`${migration}\``);
  });

  // Kind rules (wi_06303973): a kind of change named by its file brings fixed files along, noted with the reason.
  it.each([
    "src/state/migrations/20261126T1000-state-x.migration.ts",
    "src/controller/migrations/20261126T1000-x.migration.ts",
    "src/worker/migrations/",
  ])("a migration %s adds the schema snapshot, with the reason in the applied defaults", (migration) => {
    const { paths, added } = allowedAfter([migration]);
    expect(paths).toContain("schema/sqlite/controller.sql");
    expect(added).toContainEqual({ path: "schema/sqlite/controller.sql", because: migration });
    expect(kindNote([migration], "a new migration changes the schema snapshot (npm run schema:snapshot)")).toHaveLength(1);
  });

  // Three implement runs stopped with spec_conflict on 2026-12-04: a new table needed store methods outside allowed_paths.
  it.each(["src/state/migrations/20261205T1000-state-flow-steps.migration.ts", "src/activity/migrations/"])(
    "a migration %s adds the store interface and the SQL store folder, with the reason in the applied defaults",
    (migration) => {
      const { paths, added } = allowedAfter([migration]);
      for (const p of ["src/interfaces/factory-store.ts", "src/impl/store/sql/"]) expect(added).toContainEqual({ path: p, because: migration });
      expect(paths).toContain("src/impl/store/sql/");
      expect(kindNote([migration], "a new table or column is read and written through the store interface and the SQL store")).toHaveLength(1);
    },
  );

  it.each(["src/api/capabilities/items.ts", "src/api/capabilities/quotas.ts", "src/api/capabilities/"])(
    "a capability %s adds the API registry files, with the reason in the applied defaults",
    (capability) => {
      const { paths, added } = allowedAfter([capability]);
      for (const p of ["src/api/index.ts", "web/src/api/generated.ts", "docs/api/openapi.json"]) {
        expect(paths).toContain(p);
        expect(added).toContainEqual({ path: p, because: capability });
      }
      expect(paths).not.toContain("schema/sqlite/controller.sql");
      expect(kindNote([capability], "a new or changed API capability changes its registry files (npm run gen:api)")).toHaveLength(1);
    },
  );

  it("a capability with a migration also gets the schema snapshot", () => {
    const { paths } = allowedAfter(["src/api/capabilities/quotas.ts", "src/state/migrations/20261126T1000-state-quotas.migration.ts"]);
    expect(paths).toEqual(expect.arrayContaining(["src/api/index.ts", "web/src/api/generated.ts", "docs/api/openapi.json", "schema/sqlite/controller.sql"]));
  });

  it("a file that is neither a migration nor a capability adds no kind-rule file", () => {
    const kind = ["schema/sqlite/controller.sql", "src/api/index.ts", "web/src/api/generated.ts", "docs/api/openapi.json"];
    for (const file of ["src/api/registry.ts", "src/api/capabilities/sub/x.ts", "src/migrations/x.ts", "src/worker/migrations/x.sql", "docs/api/openapi.json"]) {
      expect(allowedAfter([file]).added.filter((a) => kind.includes(a.path))).toEqual([]);
    }
  });
});
