import { describe, expect, it } from "vitest";
import { applyCompanions, pathCompanionProblems, pathCompanionsConfig } from "../src/core/companions.js"; import { type PathCompanion } from "../src/shared/config-types.js";
import { parseTriage } from "../src/shared/outputs.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { SCHEMA, answer } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

describe("applyCompanions", () => {
  it("a `when` match in files_to_change adds each `also` path, naming the `when`", () => {
    const { answer: a, added } = applyCompanions(
      answer({ allowed_paths: ["src/impl/store/sqlite/"], files_to_change: ["src/impl/store/sqlite/schema.ts"] }),
      SCHEMA,
      [],
    );
    // Config entries come first; the built-in rules' paths (design 04-triage.md) follow them.
    expect((a as { allowed_paths: string[] }).allowed_paths.slice(0, 3)).toEqual([
      "src/impl/store/sqlite/",
      "src/impl/store/sql/sql-factory-store.ts",
      "tests/store-contract.test.ts",
    ]);
    expect(added.slice(0, 2)).toEqual([
      { path: "src/impl/store/sql/sql-factory-store.ts", because: "src/impl/store/sqlite/schema.ts" },
      { path: "tests/store-contract.test.ts", because: "src/impl/store/sqlite/schema.ts" },
    ]);
  });

  it("matches a path under a `when` folder, and a `when` folder under a named folder", () => {
    const folder: PathCompanion[] = [{ when: "src/x/", also: ["docs/x.md"] }];
    const paths = (allowed: string, file: string) => applyCompanions(answer({ allowed_paths: [allowed], files_to_change: [file] }), folder, []).added.map((a) => a.path);
    expect(paths("src/x/", "src/x/a.ts")).toContain("docs/x.md");
    expect(paths("src/", "src/")).toEqual(["docs/x.md"]);
    expect(paths("src/y/", "src/y/a.ts")).not.toContain("docs/x.md");
  });

  it("a `when` named only in allowed_paths adds nothing", () => {
    const a = answer({ allowed_paths: ["src/impl/store/sqlite/schema.ts"], files_to_change: [] });
    expect(applyCompanions(a, SCHEMA, []).added).toEqual([]);
  });

  it.each([
    ["docs/design.md", "docs/design/"],
    ["docs/plugins.md", "docs/plugins/"],
  ])("an index %s in files_to_change or allowed_paths adds %s and keeps the index", (index, folder) => {
    for (const a of [
      answer({ allowed_paths: [index], files_to_change: [index] }),
      answer({ allowed_paths: ["src/", index], files_to_change: ["src/a.ts"] }),
    ]) {
      const out = applyCompanions(a, [], []);
      const paths = (out.answer as { allowed_paths: string[] }).allowed_paths;
      expect(paths).toContain(index);
      expect(paths).toContain(folder);
      expect(out.added.filter((x) => x.because === index)).toEqual([{ path: folder, because: index }]);
    }
  });

  it("an answer with no `when` path and no index is unchanged, and so is its rendered spec", () => {
    const raw = answer({});
    const out = applyCompanions(raw, SCHEMA, []);
    expect(out.answer).toBe(raw);
    expect(out.added).toEqual([]);
    const spec = parseTriage(raw);
    const after = parseTriage(out.answer);
    if (!spec.ok || !after.ok) throw new Error("parse");
    expect(renderSpec(after.value, 2, { added: out.added })).toBe(renderSpec(spec.value, 2));
  });

  it("does not add a path an allowed path already covers, nor one twice", () => {
    const both: PathCompanion[] = [...SCHEMA, { when: "src/interfaces/factory-store.ts", also: SCHEMA[0]!.also }];
    const out = applyCompanions(
      answer({
        allowed_paths: ["src/impl/store/", "src/interfaces/", "tests/"],
        files_to_change: ["src/impl/store/sqlite/schema.ts", "src/interfaces/factory-store.ts"],
      }),
      both,
      [],
    );
    expect(out.added).toEqual([]);
    const twice = applyCompanions(
      answer({ allowed_paths: ["src/impl/store/sqlite/schema.ts", "src/interfaces/factory-store.ts"], files_to_change: ["src/impl/store/sqlite/schema.ts", "src/interfaces/factory-store.ts"] }),
      both,
      [],
    );
    expect(twice.added.map((a) => a.path).slice(0, 2)).toEqual(["src/impl/store/sql/sql-factory-store.ts", "tests/store-contract.test.ts"]);
    expect(twice.added.filter((a) => a.path === "tests/store-contract.test.ts")).toHaveLength(1);
  });

  it("a companion path listed only in files_to_change is accepted by parseTriage", () => {
    const raw = answer({
      allowed_paths: ["src/impl/store/sqlite/schema.ts"],
      files_to_change: ["src/impl/store/sqlite/schema.ts", "tests/store-contract.test.ts"],
    });
    expect(parseTriage(raw).ok).toBe(false);
    expect(parseTriage(applyCompanions(raw, SCHEMA, []).answer).ok).toBe(true);
  });

  it("leaves the phases' allowed_paths alone", () => {
    const phases = [
      { title: "a", problem: "p", done_criteria: ["d"], allowed_paths: ["src/impl/store/sqlite/schema.ts"] },
      { title: "b", problem: "p", done_criteria: ["d"], allowed_paths: ["docs/design.md"] },
    ];
    const out = applyCompanions(answer({ allowed_paths: ["src/impl/store/sqlite/schema.ts"], files_to_change: ["src/impl/store/sqlite/schema.ts"], phases }), SCHEMA, []);
    expect((out.answer as { phases: unknown }).phases).toEqual(phases);
  });

  it("returns a malformed answer as is", () => {
    for (const bad of [null, "x", { allowed_paths: "src/" , files_to_change: [] }]) {
      expect(applyCompanions(bad, SCHEMA, [])).toEqual({ answer: bad, added: [] });
    }
  });
});

describe("path_companions load check", () => {
  it.each<[string, unknown, RegExp]>([
    ["not a list", { when: "a", also: ["b"] }, /path_companions must be a list/],
    ["an entry that is not an object", ["a"], /path_companions\[0\] must be an object/],
    ["no when", [{ also: ["b"] }], /path_companions\[0\]\.when/],
    ["an empty when", [{ when: "a", also: ["b"] }, { when: "", also: ["b"] }], /path_companions\[1\]\.when/],
    ["an empty also", [{ when: "a", also: [] }], /path_companions\[0\]\.also/],
    ["no also", [{ when: "a" }], /path_companions\[0\]\.also/],
    ["a non-string also", [{ when: "a", also: [3] }], /path_companions\[0\]\.also/],
    ["an absolute path", [{ when: "/etc/x", also: ["b"] }], /path_companions\[0\]\.when/],
    ["an unknown key", [{ when: "a", also: ["b"], why: "x" }], /path_companions\[0\] has unknown key "why"/],
    ["an empty reason", [{ when: "a", also: ["b"], reason: " " }], /path_companions\[0\]\.reason/],
    ["a non-string reason", [{ when: "a", also: ["b"], reason: 3 }], /path_companions\[0\]\.reason/],
    ["an empty with", [{ when: "a", also: ["b"], with: [] }], /path_companions\[0\]\.with/],
    ["an absolute with", [{ when: "a", also: ["b"], with: ["/x"] }], /path_companions\[0\]\.with/],
  ])("rejects %s, naming the key and the entry index", (_, value, message) => {
    const problems = pathCompanionProblems({ path_companions: value });
    expect(problems.join("\n")).toMatch(message);
    expect(() => pathCompanionsConfig({ path_companions: value })).toThrow(message);
  });

  it("an absent key gives no companions", () => {
    expect(pathCompanionProblems({})).toEqual([]);
    expect(pathCompanionsConfig({})).toEqual([]);
  });
});
