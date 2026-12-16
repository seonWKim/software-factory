import { describe, expect, it } from "vitest";
import { selectedChecks } from "../src/core/checks.js";
import { PrePushSelection } from "../src/core/pre-push-selection.js";
import { importersOf } from "../src/core/test-selection-graph.js";
import { readersOf } from "../src/core/test-selection-reads.js";
import { DEFAULT_FULL, matchesFull, testSelectionConfig } from "../src/core/test-selection.js";
import { branch } from "./helpers/test-selection-fixture.js";

// Test selection (design 04-pre-push-gates, test tiers, 2026-12-05), on a fixture repository: which test files a
// build's checks and the merge check run for a diff, and when they run the full test command.

describe("importersOf", () => {
  it("resolves .js specifiers to .ts/.tsx sources and folder imports to index files; drops unresolved and self imports", () => {
    const known = new Set(["src/a.ts", "src/b.tsx", "src/c/index.ts", "tests/t.test.ts"]);
    const grep = [
      'tests/t.test.ts\0from "../src/a.js"', 'tests/t.test.ts\0import("../src/b.js")', 'tests/t.test.ts\0from "../src/c"',
      'tests/t.test.ts\0from "../src/nope.js"', 'src/a.ts\0from "./a.js"', "garbage",
    ].join("\n");
    const by = importersOf(grep, known);
    expect([...by.keys()].sort()).toEqual(["src/a.ts", "src/b.tsx", "src/c/index.ts"]);
    expect([...by.get("src/a.ts")!]).toEqual(["tests/t.test.ts"]);
  });

  it("type-only lines add no edge; every runtime specifier on a line does", () => {
    const known = new Set(["src/a.ts", "src/b.ts", "src/c.ts", "tests/t.test.ts"]);
    const grep = [
      'tests/t.test.ts\0import type { A } from "../src/a.js";', 'tests/t.test.ts\0  export type { A } from "../src/a.js";',
      'tests/t.test.ts\0vi.mock("../src/b.js", () => import("../src/c.js"));',
    ].join("\n");
    expect([...importersOf(grep, known).keys()].sort()).toEqual(["src/b.ts", "src/c.ts"]);
  });

  it("a const holding a relative path links that file, for a page or fixture loaded by `import(NAME)`; a const path that names no tracked file links nothing", () => {
    const known = new Set(["web/src/views/tasks.tsx", "tests/ui-shell-fixtures.tsx", "tests/t.test.ts"]);
    const grep = [
      'tests/t.test.ts\0const FIXTURES = "./ui-shell-fixtures.js";', 'tests/ui-shell-fixtures.tsx\0  const PAGE_MODULE = "../web/src/views/tasks.js";',
      'tests/t.test.ts\0const DIR = "../nowhere";',
    ].join("\n");
    expect([...importersOf(grep, known)].map(([to, from]) => [to, ...from])).toEqual([
      ["tests/ui-shell-fixtures.tsx", "tests/t.test.ts"], ["web/src/views/tasks.tsx", "tests/ui-shell-fixtures.tsx"],
    ]);
  });
});

describe("readersOf", () => {
  const known = new Set(["src/a.ts", "src/d/b.ts", "src/d/e/c.ts", "web/src/x.css", "tests/t.test.ts"]);
  const scan = (...lines: string[]) => readersOf(lines.map((l) => `tests/t.test.ts\0${l}`).join("\n"), known);
  const linked = (by: Map<string, Map<string, string>>) => [...by].map(([file, from]) => `${file} <- ${[...from.values()].join(" ")}`).sort();

  it("links each literal form: a string, join/resolve of literals, new URL from import.meta.url, a const root, dirname(fileURLToPath(import.meta.url)) and a glob's folder", () => {
    expect(linked(scan('readFileSync("src/a.ts")'))).toEqual(["src/a.ts <- src/a.ts"]);
    expect(linked(scan('await readFile(resolve(import.meta.dirname, "../web/src", "x.css"))'))).toEqual(["web/src/x.css <- web/src/x.css"]);
    expect(linked(scan('existsSync(new URL("../src/d/e/", import.meta.url))'))).toEqual(["src/d/e/c.ts <- src/d/e/"]);
    expect(linked(scan('const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");', 'readdirSync(join(ROOT, "src", "d"))'))).toEqual([
      "src/d/b.ts <- src/d/", "src/d/e/c.ts <- src/d/",
    ]);
    expect(linked(scan('for (const f of glob("src/d/**/*.ts")) {}'))).toEqual(["src/d/b.ts <- src/d/", "src/d/e/c.ts <- src/d/"]);
  });

  it("links nothing for a variable, an expression not built from literals, a path outside the repository or the repository root", () => {
    expect(linked(scan(
      "readFileSync(file)", "readFileSync(join(dir, name))", "readFileSync(`src/${name}.ts`)", 'readFileSync("/etc/hosts")',
      'readFileSync(join(import.meta.dirname, "..", "..", "src", "a.ts"))', 'readdirSync(join(import.meta.dirname, ".."))', 'readFileSync("src/a" + ".ts")',
    ))).toEqual([]);
  });
});

describe("selectedChecks", () => {
  const TYPECHECK = ["npm", "run", "typecheck"];
  const TEST = ["npm", "test"];
  const diffOnly = (files: string[]) => async (args: string[]) => (args[0] === "diff" ? files.map((f) => `${f}\0`).join("") : "");
  const cfg = (o: { hubs?: string[]; always?: string[]; full?: string[] }) => ({ hubs: [], always: [], full: DEFAULT_FULL, ...o });

  it("narrows only the command equal to repo.test_command, appending the files as the base rerun does, and logs the selection", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: cfg({ always: ["tests/arch/"] }) };
    const out = await selectedChecks(repo, [TYPECHECK, TEST, ["npm", "run", "lint"]], diffOnly(["docs/a.md"]), "base", (l) => lines.push(l));
    expect(out.commands).toEqual([TYPECHECK, ["npm", "test", "--", "tests/arch/"], ["npm", "run", "lint"]]);
    expect(lines).toEqual(["test selection: 1 files, no source or test file changed and no test reads a changed file: the always-run list only: tests/arch/"]);
  });

  it("narrows a Gradle test command with `--tests \"*.<BaseName>\"` filters, as the base rerun does", async () => {
    const gradle = ["./gradlew", "--offline", "test"];
    const repo = { test_command: gradle, test_selection: cfg({ always: ["src/test/java/com/acme/FooTest.java"] }) };
    const out = await selectedChecks(repo, [gradle], diffOnly(["docs/a.md"]), "base", () => {});
    expect(out.commands).toEqual([[...gradle, "--tests", "*.FooTest"]]);
  });

  it("a full selection leaves the command whole and logs why", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: cfg({ hubs: ["src/compose.ts"] }) };
    expect((await selectedChecks(repo, [TYPECHECK, TEST], diffOnly(["src/compose.ts"]), "base", (l) => lines.push(l))).commands).toEqual([TYPECHECK, TEST]);
    expect(lines).toEqual(["test selection: full: hub file src/compose.ts changed"]);
  });

  it("a change to a file on the full list runs the whole command; a file beside it does not", async () => {
    const repo = { test_command: TEST, test_selection: cfg({ always: ["tests/arch/"], full: ["package.json", "scripts/"] }) };
    for (const changed of [["src/x.ts", "package.json"], ["scripts/build.mjs"]]) {
      expect((await selectedChecks(repo, [TEST], diffOnly(changed), "base", () => {})).commands, changed.join(" ")).toEqual([TEST]);
    }
    expect((await selectedChecks(repo, [TEST], diffOnly(["web/package.json"]), "base", () => {})).commands).toEqual([["npm", "test", "--", "tests/arch/"]]);
  });

  it("logs one line per test picked by a read after the reason line, naming the path read (a folder ends in /)", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: cfg({}) };
    const b = branch({ "src/units/b.unit.ts": "// changed\n", "src/read/one.ts": "export const one = 2;\n" });
    await selectedChecks(repo, [TEST], b.read, b.base, (l) => lines.push(l));
    expect(lines).toEqual([
      "test selection: 4 files, 4 reaching the 2 changed files, plus 0 always-run: tests/reads-one.test.ts tests/reads-units.test.ts tests/reads-url.test.ts tests/uses-reader.test.ts",
      "test selection: tests/reads-one.test.ts reads src/read/one.ts",
      "test selection: tests/reads-units.test.ts reads src/units/",
      "test selection: tests/reads-url.test.ts reads src/read/one.ts",
    ]);
  });

  it("without repo.test_selection every command runs whole and nothing is read or logged", async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => {
      throw new Error("no git call expected");
    };
    expect(await selectedChecks({ test_command: TEST }, [TYPECHECK, TEST], read, "base", (l) => lines.push(l))).toEqual({ commands: [TYPECHECK, TEST], selection: null });
    expect(lines).toEqual([]);
  });

  it("a selection git cannot make runs the full command, logged as full", async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => {
      throw new Error("fatal: bad revision");
    };
    const repo = { test_command: TEST, test_selection: cfg({}) };
    expect((await selectedChecks(repo, [TEST], read, "base", (l) => lines.push(l))).commands).toEqual([TEST]);
    expect(lines).toEqual(["test selection: full: the selection failed: fatal: bad revision"]);
  });

  it("for the Stop check a hub change is narrowed, not whole", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: cfg({ hubs: ["src/compose.ts"], always: ["tests/arch/"] }) };
    const out = await selectedChecks(repo, [TYPECHECK, TEST], diffOnly(["src/compose.ts"]), "base", (l) => lines.push(l), { stop: true });
    expect(out.commands).toEqual([TYPECHECK, ["npm", "test", "--", "tests/arch/"]]);
    expect(out.selection).toMatchObject({ full: false });
  });

  it("for the Stop check a selection git cannot make runs the always-run list only, logged with why", async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => {
      throw new Error("fatal: bad revision");
    };
    const repo = { test_command: TEST, test_selection: cfg({ always: ["tests/arch/", "tests/b.test.ts"] }) };
    expect((await selectedChecks(repo, [TEST], read, "base", (l) => lines.push(l), { stop: true })).commands).toEqual([["npm", "test", "--", "tests/arch/", "tests/b.test.ts"]]);
    expect(lines).toEqual(["test selection: 2 files, the selection failed (fatal: bad revision): the always-run list only: tests/arch/ tests/b.test.ts"]);
  });
});

describe("matchesFull", () => {
  it("a folder entry is a prefix, a * matches within one segment, any other entry is that file at its path", () => {
    expect(matchesFull("scripts/", "scripts/responsive/cdp.mjs")).toBe(true);
    expect(matchesFull("scripts/", "src/scripts/x.ts")).toBe(false);
    expect(matchesFull("tsconfig*.json", "tsconfig.test.json")).toBe(true);
    expect(matchesFull("tsconfig*.json", "web/tsconfig.json")).toBe(false);
    expect(matchesFull("vitest.config.*", "vitest.config.ts")).toBe(true);
    expect(matchesFull("vitest.config.*", "vitest.config.d/x.ts")).toBe(false);
    expect(matchesFull("package.json", "web/package.json")).toBe(false);
  });
});

describe("testSelectionConfig", () => {
  it("absent is valid and off; hubs files, always files or prefixes and full patterns load; full defaults to DEFAULT_FULL", () => {
    expect(testSelectionConfig(undefined)).toEqual({});
    expect(testSelectionConfig({ hubs: ["src/compose.ts"], always: ["tests/architecture/", "tests/boundaries.test.ts"] })).toEqual({
      test_selection: { hubs: ["src/compose.ts"], always: ["tests/architecture/", "tests/boundaries.test.ts"], full: DEFAULT_FULL },
    });
    expect(testSelectionConfig({ hubs: [], always: [], full: ["scripts/", "tsconfig*.json"] })).toEqual({ test_selection: { hubs: [], always: [], full: ["scripts/", "tsconfig*.json"] } });
  });

  it("any other value fails naming repo.test_selection", () => {
    const bad: unknown[] = [
      null, [], "src/", { hubs: [] }, { always: [] }, { hubs: [], always: [], extra: 1 },
      { hubs: ["src/"], always: [] }, { hubs: ["/abs.ts"], always: [] }, { hubs: ["../up.ts"], always: [] }, { hubs: [""], always: [] },
      { hubs: [], always: ["tests//x"] }, { hubs: [], always: [1] }, { hubs: "src/compose.ts", always: [] },
      { hubs: [], always: [], full: "package.json" }, { hubs: [], always: [], full: ["/etc/x"] },
    ];
    for (const v of bad) expect(() => testSelectionConfig(v), JSON.stringify(v)).toThrow(/^repo\.test_selection/);
  });
});

describe("one build's selection (PrePushSelection)", () => {
  const TEST = ["npm", "test"];
  const repo = { test_command: TEST, test_selection: { hubs: [], always: ["tests/arch/"], full: DEFAULT_FULL } };
  const docsOnly = async (args: string[]) => (args[0] === "diff" ? "docs/a.md\0" : "");

  it("runs the test command on the selection and records the last selection; none made records nothing", async () => {
    const sel = new PrePushSelection(repo, () => {});
    expect(sel.record()).toBeNull();
    expect(await sel.commands([TEST], docsOnly, "base")).toEqual([["npm", "test", "--", "tests/arch/"]]);
    expect(sel.record()).toEqual({ full: false, files: ["tests/arch/"], reason: "1 files, no source or test file changed and no test reads a changed file: the always-run list only" });
  });
});
