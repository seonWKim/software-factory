import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectTests } from "../src/core/test-selection.js";
import { CFG, branch } from "./helpers/test-selection-fixture.js";

describe("selectTests", () => {
  it("a change to web/src/views/calendar.tsx alone picks exactly the tests that reach it, directly or through non-hub files, plus the always-run list", async () => {
    const b = branch({ "web/src/views/calendar.tsx": "export const Calendar = () => 1;\n" });
    const s = await selectTests(b.read, b.base, CFG);
    expect(s).toEqual({
      full: false,
      files: [
        "tests/actual.test.ts", "tests/calendar.test.tsx", "tests/mocked.test.ts", "tests/required.test.ts", "tests/side.test.ts", "tests/views.test.ts",
        "tests/arch/", "tests/always.test.ts",
      ],
      reason: "8 files, 6 reaching the 1 changed files, plus 2 always-run",
      changed: ["web/src/views/calendar.tsx"],
    });
  });

  it("a change to a hub or to a global file on the full list (package files, test setup, vitest and TypeScript config) runs the full command, naming why", async () => {
    const cases: [string, string][] = [
      ["src/hub.ts", "full: hub file src/hub.ts changed"],
      ["package.json", "full: global file package.json changed (full list: package.json)"],
      ["package-lock.json", "full: global file package-lock.json changed (full list: package-lock.json)"],
      ["tests/setup/root.ts", "full: global file tests/setup/root.ts changed (full list: tests/setup/)"],
      ["vitest.config.ts", "full: global file vitest.config.ts changed (full list: vitest.config.*)"],
      ["tsconfig.json", "full: global file tsconfig.json changed (full list: tsconfig*.json)"],
      ["tsconfig.test.json", "full: global file tsconfig.test.json changed (full list: tsconfig*.json)"],
    ];
    for (const [path, reason] of cases) {
      const b = branch({ [path]: "// changed\n", "src/other.ts": "export const other = 2;\n" });
      expect(await selectTests(b.read, b.base, CFG), path).toEqual({ full: true, reason });
    }
  });

  it("with goWhole false a changed hub or full-list file is an ordinary changed file: its test importers plus the always-run list", async () => {
    const hub = branch({ "src/hub.ts": "export const hub = 2;\n" });
    expect(await selectTests(hub.read, hub.base, CFG, { goWhole: false })).toEqual({
      full: false,
      files: ["tests/hubbed.test.ts", "tests/arch/", "tests/always.test.ts"],
      reason: "3 files, 1 reaching the 1 changed files, plus 2 always-run",
      changed: ["src/hub.ts"],
    });
    const pkg = branch({ "package.json": "// changed\n" });
    expect(await selectTests(pkg.read, pkg.base, CFG, { goWhole: false })).toMatchObject({
      full: false, files: ["tests/arch/", "tests/always.test.ts"], changed: ["package.json"],
    });
  });

  it("a change to a helper under tests/helpers/ selects the tests importing it, directly or through another helper, not the full command", async () => {
    const b = branch({ "tests/helpers/fixture.ts": "export const f = 2;\n" });
    expect(await selectTests(b.read, b.base, CFG)).toMatchObject({
      full: false, files: ["tests/uses-fixture.test.ts", "tests/uses-outer.test.ts", "tests/arch/", "tests/always.test.ts"], changed: ["tests/helpers/fixture.ts"],
    });
  });

  it("a changed test file is picked even when nothing imports it; a deleted source file still reaches its importers", async () => {
    const b = branch({ "tests/lonely.test.ts": "it.todo('changed');\n", "src/other.ts": null });
    const s = await selectTests(b.read, b.base, CFG);
    expect(s).toMatchObject({ full: false, files: ["tests/broken.test.ts", "tests/lonely.test.ts", "tests/other.test.ts", "tests/arch/", "tests/always.test.ts"] });
  });

  it("a change to no source or test file that no test reads (docs only) runs only the always-run list, and says so", async () => {
    const b = branch({ "docs/notes.md": "more notes\n" });
    expect(await selectTests(b.read, b.base, CFG)).toEqual({
      full: false, files: ["tests/arch/", "tests/always.test.ts"], reason: "2 files, no source or test file changed and no test reads a changed file: the always-run list only", changed: ["docs/notes.md"],
    });
  });

  it("a change outside the import graph that a test reads by literal path (docs/guide.md) selects that test", async () => {
    const b = branch({ "docs/guide.md": "a new guide\n" });
    expect(await selectTests(b.read, b.base, CFG)).toEqual({
      full: false, files: ["tests/reads-docs.test.ts", "tests/arch/", "tests/always.test.ts"], reason: "3 files, 1 reaching the 1 changed files, plus 2 always-run",
      changed: ["docs/guide.md"], reads: [{ test: "tests/reads-docs.test.ts", path: "docs/guide.md" }],
    });
  });

  it("with this repository's full list, scripts/, factory.config.json and a tsconfig run the full command", async () => {
    const full = ["package.json", "package-lock.json", "tsconfig*.json", "vitest.config.*", "tests/setup/", "scripts/", "factory.config.json"];
    for (const path of ["scripts/build.mjs", "factory.config.json"]) {
      const b = branch({ [path]: "// changed\n" });
      expect(await selectTests(b.read, b.base, { ...CFG, full }), path).toMatchObject({ full: true });
    }
  });

  it("a test reading one source file by literal path is selected when that file changes, naming the read; a helper that reads it is walked", async () => {
    const b = branch({ "src/read/one.ts": "export const one = 2;\n" });
    expect(await selectTests(b.read, b.base, CFG)).toEqual({
      full: false,
      files: ["tests/reads-one.test.ts", "tests/reads-url.test.ts", "tests/uses-reader.test.ts", "tests/arch/", "tests/always.test.ts"],
      reason: "5 files, 3 reaching the 1 changed files, plus 2 always-run",
      changed: ["src/read/one.ts"],
      reads: [{ test: "tests/reads-one.test.ts", path: "src/read/one.ts" }, { test: "tests/reads-url.test.ts", path: "src/read/one.ts" }],
    });
  });

  it("a test reading a literal path is not selected when an unrelated file changes", async () => {
    const b = branch({ "src/other.ts": "export const other = 2;\n" });
    const s = await selectTests(b.read, b.base, CFG);
    expect(s).toEqual({
      full: false, files: ["tests/broken.test.ts", "tests/other.test.ts", "tests/arch/", "tests/always.test.ts"],
      reason: "4 files, 2 reaching the 1 changed files, plus 2 always-run", changed: ["src/other.ts"],
    });
  });

  it("a folder read through a const bound to a join of import.meta.dirname selects the test for a change to any file under that folder", async () => {
    for (const path of ["src/units/b.unit.ts", "src/units/a/a.unit.ts"]) {
      const b = branch({ [path]: "// changed\n" });
      expect(await selectTests(b.read, b.base, CFG), path).toMatchObject({
        full: false, files: ["tests/reads-units.test.ts", "tests/arch/", "tests/always.test.ts"], reads: [{ test: "tests/reads-units.test.ts", path: "src/units/" }],
      });
    }
  });

  it("a test reading a variable path keeps today's selection: only its own change or its imports select it", async () => {
    const b = branch({ "src/read/one.ts": "export const one = 2;\n", "src/units/b.unit.ts": "// changed\n", "src/other.ts": "export const other = 2;\n" });
    const s = await selectTests(b.read, b.base, CFG);
    expect(s.full ? [] : s.files).not.toContain("tests/reads-variable.test.ts");
    const own = branch({ "tests/reads-variable.test.ts": "// changed\n" });
    expect(await selectTests(own.read, own.base, CFG)).toEqual({
      full: false, files: ["tests/reads-variable.test.ts", "tests/arch/", "tests/always.test.ts"],
      reason: "3 files, 1 reaching the 1 changed files, plus 2 always-run", changed: ["tests/reads-variable.test.ts"],
    });
  });

  it("in this repository, a change to src/controller/units/kernel.ts selects tests/item-page.test.tsx, which reads src/controller/units/", async () => {
    const root = join(import.meta.dirname, "..");
    const read = async (args: string[]) =>
      args[0] === "diff" ? "src/controller/units/kernel.ts\0" : execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const s = await selectTests(read, "base", { hubs: [], always: [], full: [] });
    expect(s.full ? [] : s.files).toContain("tests/item-page.test.tsx");
    expect(s.full ? [] : s.reads).toContainEqual({ test: "tests/item-page.test.tsx", path: "src/controller/units/" });
  });

  it("an always-run file the diff also reaches is listed once", async () => {
    const b = branch({ "tests/always.test.ts": "// changed\n" });
    expect(await selectTests(b.read, b.base, CFG)).toMatchObject({ full: false, files: ["tests/always.test.ts", "tests/arch/"] });
  });
});
