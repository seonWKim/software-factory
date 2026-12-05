import { describe, expect, it } from "vitest";
import { PrePushSelection, selectedChecks } from "../src/core/checks.js";
import { type CheckRound } from "../src/shared/checks.js";
import type { LearnedSettingChange, SetLearnedSettingInput } from "../src/shared/stores/learned-settings.js";
import { ENFORCE_AFTER, MODE_KEY, type SelectionRecord, cleanCursor, importersOf, mergeMiss, readersOf, nextMode, noteSelection, selectionMode, testSelectionConfig, uncovered } from "../src/core/test-selection.js";
import { type SelectionMode } from "../src/shared/checks.js";
import type { Run, RunId, Timestamp, WorkItemId } from "../src/shared/types.js";
import { branch } from "./helpers/test-selection-fixture.js";

// Test selection before push (design §4, decided 2026-11-21), on a fixture repository: which test files the check
// before push runs for a branch's diff, and when it runs the full test command.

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

  it("in enforce mode narrows only the command equal to repo.test_command, appending the files as the base rerun does, and logs the selection", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: { hubs: [], always: ["tests/arch/"] } };
    const out = await selectedChecks(repo, [TYPECHECK, TEST, ["npm", "run", "lint"]], diffOnly(["docs/a.md"]), "base", (l) => lines.push(l), "enforce");
    expect(out.commands).toEqual([TYPECHECK, ["npm", "test", "--", "tests/arch/"], ["npm", "run", "lint"]]);
    expect(lines).toEqual(["test selection (enforce): 1 files, no source or test file changed: the always-run list only: tests/arch/"]);
  });

  it("in enforce mode narrows a Gradle test command with `--tests \"*.<BaseName>\"` filters, as the base rerun does", async () => {
    const gradle = ["./gradlew", "--offline", "test"];
    const repo = { test_command: gradle, test_selection: { hubs: [], always: ["src/test/java/com/acme/FooTest.java"] } };
    const out = await selectedChecks(repo, [gradle], diffOnly(["docs/a.md"]), "base", () => {}, "enforce");
    expect(out.commands).toEqual([[...gradle, "--tests", "*.FooTest"]]);
  });

  it("in shadow mode every command runs whole; the selection is still made, returned and logged", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: { hubs: [], always: ["tests/arch/"] } };
    const out = await selectedChecks(repo, [TYPECHECK, TEST], diffOnly(["docs/a.md"]), "base", (l) => lines.push(l), "shadow");
    expect(out.commands).toEqual([TYPECHECK, TEST]);
    expect(out.selection).toMatchObject({ full: false, files: ["tests/arch/"], changed: ["docs/a.md"] });
    expect(lines).toEqual(["test selection (shadow): 1 files, no source or test file changed: the always-run list only: tests/arch/"]);
  });

  it("a full selection leaves the command whole and logs why", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: { hubs: ["src/compose.ts"], always: [] } };
    expect((await selectedChecks(repo, [TYPECHECK, TEST], diffOnly(["src/compose.ts"]), "base", (l) => lines.push(l), "enforce")).commands).toEqual([TYPECHECK, TEST]);
    expect(lines).toEqual(["test selection (enforce): full: hub file src/compose.ts changed"]);
  });

  it("logs one line per test picked by a read after the reason line, naming the path read (a folder ends in /)", async () => {
    const lines: string[] = [];
    const repo = { test_command: TEST, test_selection: { hubs: [], always: [] } };
    const b = branch({ "src/units/b.unit.ts": "// changed\n", "src/read/one.ts": "export const one = 2;\n" });
    await selectedChecks(repo, [TEST], b.read, b.base, (l) => lines.push(l), "shadow");
    expect(lines).toEqual([
      "test selection (shadow): 4 files, 4 reaching the 2 changed source and test files, plus 0 always-run: tests/reads-one.test.ts tests/reads-units.test.ts tests/reads-url.test.ts tests/uses-reader.test.ts",
      "test selection (shadow): tests/reads-one.test.ts reads src/read/one.ts",
      "test selection (shadow): tests/reads-units.test.ts reads src/units/",
      "test selection (shadow): tests/reads-url.test.ts reads src/read/one.ts",
    ]);
  });

  it("without repo.test_selection every command runs whole and nothing is read or logged", async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => {
      throw new Error("no git call expected");
    };
    expect(await selectedChecks({ test_command: TEST }, [TYPECHECK, TEST], read, "base", (l) => lines.push(l), "enforce")).toEqual({ commands: [TYPECHECK, TEST], selection: null });
    expect(lines).toEqual([]);
  });

  it("a selection git cannot make runs the full command, logged as full", async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => {
      throw new Error("fatal: bad revision");
    };
    const repo = { test_command: TEST, test_selection: { hubs: [], always: [] } };
    expect((await selectedChecks(repo, [TEST], read, "base", (l) => lines.push(l), "enforce")).commands).toEqual([TEST]);
    expect(lines).toEqual(["test selection (enforce): full: the selection failed: fatal: bad revision"]);
  });
});

describe("testSelectionConfig", () => {
  it("absent is valid and off; hubs files and always files or prefixes ending in / load", () => {
    expect(testSelectionConfig(undefined)).toEqual({});
    expect(testSelectionConfig({ hubs: ["src/compose.ts"], always: ["tests/architecture/", "tests/boundaries.test.ts"] })).toEqual({
      test_selection: { hubs: ["src/compose.ts"], always: ["tests/architecture/", "tests/boundaries.test.ts"] },
    });
  });

  it("any other value fails naming repo.test_selection", () => {
    const bad: unknown[] = [
      null, [], "src/", { hubs: [] }, { always: [] }, { hubs: [], always: [], extra: 1 },
      { hubs: ["src/"], always: [] }, { hubs: ["/abs.ts"], always: [] }, { hubs: ["../up.ts"], always: [] }, { hubs: [""], always: [] },
      { hubs: [], always: ["tests//x"] }, { hubs: [], always: [1] }, { hubs: "src/compose.ts", always: [] },
    ];
    for (const v of bad) expect(() => testSelectionConfig(v), JSON.stringify(v)).toThrow(/^repo\.test_selection/);
  });
});

/** The store calls the mode needs, in memory: learned values with their change rows, and cursors. */
function fakeModeStore(runs: Run[] = []) {
  const learned = new Map<string, string>();
  const cursors = new Map<string, string>();
  const changes: LearnedSettingChange[] = [];
  return {
    changes, cursors,
    async getLearnedSetting(project: string, key: string) {
      const value = learned.get(`${project}|${key}`);
      return value === undefined ? null : { project, key, value, updated_at: "t" as Timestamp };
    },
    async setLearnedSetting(i: SetLearnedSettingInput) {
      if ((learned.get(`${i.project}|${i.key}`) ?? null) !== i.expected) return null;
      learned.set(`${i.project}|${i.key}`, i.value);
      const c = { seq: changes.length + 1, project: i.project, key: i.key, old_value: i.expected, new_value: i.value, evidence_run_ids: i.evidence_run_ids, window_end: i.window_end, actor: i.actor, at: i.window_end };
      changes.push(c);
      return c;
    },
    async getCursor(name: string) {
      return cursors.get(name) ?? null;
    },
    async advanceCursor(name: string, expected: string | null, next: string) {
      if ((cursors.get(name) ?? null) !== expected) return false;
      cursors.set(name, next);
      return true;
    },
    async listRuns() {
      return runs;
    },
  };
}
const clock = { now: () => new Date("2026-11-21T00:00:00.000Z"), sleep: async () => undefined };
const P = "proj";
const RUN = "run_1" as RunId;

describe("shadow mode: the mode rule", () => {
  it("in shadow mode the 50th clean run in a row switches to enforce, the 49th does not; a miss resets the count", () => {
    expect(ENFORCE_AFTER).toBe(50);
    expect(nextMode({ mode: "shadow", clean: 48 }, "clean")).toEqual({ mode: "shadow", clean: 49 });
    expect(nextMode({ mode: "shadow", clean: 49 }, "clean")).toEqual({ mode: "enforce", clean: 0 });
    expect(nextMode({ mode: "shadow", clean: 49 }, "miss")).toEqual({ mode: "shadow", clean: 0 });
  });

  it("in enforce mode a clean run changes nothing; a merge-check miss goes back to shadow with the count reset", () => {
    expect(nextMode({ mode: "enforce", clean: 0 }, "clean")).toEqual({ mode: "enforce", clean: 0 });
    expect(nextMode({ mode: "enforce", clean: 3 }, "merge_miss")).toEqual({ mode: "shadow", clean: 0 });
  });

  it("a failing file is covered by its own name or by an always-run prefix ending in /", () => {
    expect(uncovered(["tests/a.test.ts", "tests/arch/"], ["tests/a.test.ts", "tests/arch/x.test.ts", "tests/architecture.test.ts", "tests/b.test.ts"]))
      .toEqual(["tests/architecture.test.ts", "tests/b.test.ts"]);
  });
});

describe("shadow mode: the stored switches", () => {
  it("no stored mode is shadow; 49 clean runs only count, the 50th writes one change row to enforce with the run as evidence", async () => {
    const store = fakeModeStore();
    expect(await selectionMode(store, P)).toBe("shadow");
    for (let i = 0; i < ENFORCE_AFTER - 1; i++) expect(await noteSelection({ store, clock }, P, "clean", RUN)).toBeNull();
    expect(store.cursors.get(cleanCursor(P))).toBe("49");
    expect(store.changes).toEqual([]);
    expect(await noteSelection({ store, clock }, P, "clean", "run_50" as RunId)).toBe("enforce");
    expect(await selectionMode(store, P)).toBe("enforce");
    expect(store.changes.map((c) => [c.key, c.old_value, c.new_value, c.evidence_run_ids])).toEqual([[MODE_KEY, null, '"enforce"', ["run_50"]]]);
    expect(store.cursors.get(cleanCursor(P))).toBe("0");
  });

  it("a miss in shadow mode resets the count and writes no change row; a merge-check miss in enforce writes the switch back", async () => {
    const store = fakeModeStore();
    store.cursors.set(cleanCursor(P), "12");
    expect(await noteSelection({ store, clock }, P, "miss", RUN)).toBeNull();
    expect(store.cursors.get(cleanCursor(P))).toBe("0");
    expect(store.changes).toEqual([]);
    await store.setLearnedSetting({ project: P, key: MODE_KEY, expected: null, value: '"enforce"', evidence_run_ids: [], window_end: "w" as Timestamp, actor: "a" });
    store.cursors.set(cleanCursor(P), "3");
    expect(await noteSelection({ store, clock }, P, "merge_miss", RUN)).toBe("shadow");
    expect(store.changes.at(-1)).toMatchObject({ old_value: '"enforce"', new_value: '"shadow"', evidence_run_ids: [RUN] });
    expect(store.cursors.get(cleanCursor(P))).toBe("0");
  });

  it("a count another worker moved meanwhile is read again, not overwritten", async () => {
    const store = fakeModeStore();
    const advance = store.advanceCursor.bind(store);
    let raced = false;
    store.advanceCursor = async (name, expected, next) => {
      if (!raced) {
        raced = true;
        store.cursors.set(name, "5"); // the other worker's count lands first
      }
      return advance(name, expected, next);
    };
    await noteSelection({ store, clock }, P, "clean", RUN);
    expect(store.cursors.get(cleanCursor(P))).toBe("6");
  });
});

describe("shadow mode: one check before push (PrePushSelection)", () => {
  const TEST = ["npm", "test"];
  const repo = { test_command: TEST, test_selection: { hubs: [], always: ["tests/arch/"] } };
  const docsOnly = async (args: string[]) => (args[0] === "diff" ? "docs/a.md\0" : "");
  const round = (ok: boolean, tail = "", command = TEST): CheckRound => {
    const r = { command, ok, how: ok ? "passed" : "exited 1", tail };
    return { results: [r], failed: ok ? null : r };
  };
  const open = async (mode?: SelectionMode) => {
    const store = fakeModeStore();
    if (mode) await store.setLearnedSetting({ project: P, key: MODE_KEY, expected: null, value: JSON.stringify(mode), evidence_run_ids: [], window_end: "w" as Timestamp, actor: "a" });
    const lines: string[] = [];
    return { store, lines, sel: await PrePushSelection.open(store, repo, P, (l) => lines.push(l)) };
  };

  it("shadow: the failing test files of the whole command outside the selection are misses, recorded with the changed files; the run resets the count", async () => {
    const { store, lines, sel } = await open();
    expect(await sel.commands([TEST], docsOnly, "base")).toEqual([TEST]);
    sel.saw(round(false, " FAIL  tests/arch/a.test.ts > in\n FAIL  tests/far.test.ts > out\n"));
    expect(sel.record()).toEqual({
      mode: "shadow", full: false, files: ["tests/arch/"], reason: "1 files, no source or test file changed: the always-run list only",
      misses: ["tests/far.test.ts"], changed: ["docs/a.md"],
    });
    store.cursors.set(cleanCursor(P), "9");
    await sel.note({ store, clock }, P, RUN);
    expect(store.cursors.get(cleanCursor(P))).toBe("0");
    expect(lines).toContain("test selection miss: tests/far.test.ts (changed: docs/a.md)");
  });

  it("shadow: a failure inside the selection is no miss and the run counts clean; a run whose test command never ran is not counted", async () => {
    const inside = await open();
    await inside.sel.commands([TEST], docsOnly, "base");
    inside.sel.saw(round(false, " FAIL  tests/arch/a.test.ts > in\n"));
    expect(inside.sel.record()).not.toHaveProperty("misses");
    await inside.sel.note({ store: inside.store, clock }, P, RUN);
    expect(inside.store.cursors.get(cleanCursor(P))).toBe("1");

    const typecheckOnly = await open();
    await typecheckOnly.sel.commands([["npm", "run", "typecheck"], TEST], docsOnly, "base");
    typecheckOnly.sel.saw(round(false, "error TS2322", ["npm", "run", "typecheck"]));
    await typecheckOnly.sel.note({ store: typecheckOnly.store, clock }, P, RUN);
    expect(typecheckOnly.store.cursors.get(cleanCursor(P))).toBeUndefined();
  });

  it("enforce: the test command runs on the selection only, and the run is not counted", async () => {
    const { store, sel } = await open("enforce");
    expect(await sel.commands([TEST], docsOnly, "base")).toEqual([["npm", "test", "--", "tests/arch/"]]);
    sel.saw(round(true, "", ["npm", "test", "--", "tests/arch/"]));
    await sel.note({ store, clock }, P, RUN);
    expect(store.cursors.get(cleanCursor(P))).toBeUndefined();
    expect(sel.record()).toMatchObject({ mode: "enforce", files: ["tests/arch/"] });
  });
});

describe("shadow mode: the merge check's miss (mergeMiss)", () => {
  const item = { id: "wi_1" as WorkItemId, project: P };
  const finished = (rec: SelectionRecord | null): Run => ({ outcome: { status: "succeeded", summary: "s", data: rec ? { test_selection: rec } : {} } }) as Run;
  const enforced: SelectionRecord = { mode: "enforce", full: false, files: ["tests/a.test.ts", "tests/arch/"], reason: "r" };

  it("a failing file the item's last enforced, narrowed selection left out switches the project back to shadow", async () => {
    const store = fakeModeStore([finished({ ...enforced, files: ["tests/old.test.ts"] }), finished(enforced), finished(null)]);
    await store.setLearnedSetting({ project: P, key: MODE_KEY, expected: null, value: '"enforce"', evidence_run_ids: [], window_end: "w" as Timestamp, actor: "a" });
    expect(await mergeMiss({ store, clock }, item, ["tests/a.test.ts", "tests/arch/x.test.ts", "tests/b.test.ts"], RUN)).toEqual({ selection_miss: ["tests/b.test.ts"] });
    expect(await selectionMode(store, P)).toBe("shadow");
  });

  it("no miss when the selection covered every failing file, ran in shadow mode, was full, or none was recorded", async () => {
    const cases: [string, SelectionRecord | null, string][] = [
      ["covered", enforced, "tests/a.test.ts"],
      ["shadow", { ...enforced, mode: "shadow" }, "tests/b.test.ts"],
      ["full", { ...enforced, full: true, files: [] }, "tests/b.test.ts"],
      ["none recorded", null, "tests/b.test.ts"],
    ];
    for (const [name, rec, failing] of cases) {
      const store = fakeModeStore([finished(rec)]);
      await store.setLearnedSetting({ project: P, key: MODE_KEY, expected: null, value: '"enforce"', evidence_run_ids: [], window_end: "w" as Timestamp, actor: "a" });
      expect(await mergeMiss({ store, clock }, item, [failing], RUN), name).toEqual({});
      expect(await selectionMode(store, P), name).toBe("enforce");
    }
  });
});
