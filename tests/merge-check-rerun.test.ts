// One rerun of failing test files in a merge-check run (fake sandbox).

import { describe, expect, it } from "vitest";
import { renderMergeCheckFailure } from "../src/worker/support.js";
import { config } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { issue, system } from "./helpers/store.js";

// A failing check list whose output names failing test files reruns only those files once, with the same command
// (design §4). A passing rerun is green, listing the flaky tests, and the list goes on; a failing rerun, one that
// cannot start, or a failure naming no test file stays red with the first failure. The install command and the UI
// check are never rerun.
describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
  const FAIL = " FAIL  tests/a.test.ts > suite > flaky\n FAIL  tests/b.test.ts > other > case\n";
  type Reply = { exit: number; out?: string } | "throw";

  /**
   * Each command's replies by its argv joined with spaces, one per call in order (then exit 0). `selection`: the repo's
   * test selection, with `changed` the merged result's changed files and `graph` the import grep's output.
   */
  type Selecting = { config: { hubs: string[]; always: string[]; full: string[] }; changed: string[]; graph: string };
  async function rerunRun(replies: Record<string, Reply[]>, o: { ui?: true; selection?: Selecting; checks?: string[][]; full?: { tip: string | null; ui: boolean } } = {}) {
    const repo = {
      ...config.repo, check_commands: o.checks ?? [["npm", "test"], ["npm", "run", "lint"]],
      ...(o.ui ? { ui_check: { command: ["npm", "run", "check:responsive"], paths: ["web/"] } } : {}),
      ...(o.selection ? { test_selection: o.selection.config } : {}),
    };
    const f = await pipeline({ config: { repo } });
    f.sandbox.changedFiles = o.selection?.changed ?? ["web/a.css"];
    f.sandbox.markers = o.selection?.graph ?? "";
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, eo) => {
      const r = await exec(h, cmd, eo);
      const reply = replies[cmd.join(" ")]?.shift();
      if (reply === "throw") throw new Error("spawn ENOENT");
      return reply === undefined ? r : { ...r, exit_code: reply.exit, stdout: reply.out ?? "" };
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: {
        kind: "merge-check", idempotency_key: "mc-1",
        input: { merge_check: o.full ? { base_ref: "main", branches: [], full_suite: o.full } : { base_ref: "main", branches: [`factory/${item.id}`] } },
      },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await f.w1.tick()).toBe(true);
    const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
    return { commands: f.sandbox.commands, gitCalls: f.sandbox.gitCalls, outcome, data: outcome?.status === "succeeded" ? outcome.data : {} };
  }

  it("a fail-then-pass test file is rerun alone, the list goes on, and the green result lists the flaky tests", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts", "npm run lint"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(r.data.flaky_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
  });

  it("a green result with no rerun lists no flaky tests", async () => {
    const r = await rerunRun({});
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(r.data).not.toHaveProperty("flaky_tests");
  });

  it("a rerun that fails too stays red with the failing tests named, and nothing more runs", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts tests/b.test.ts": [{ exit: 1, out: FAIL }] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm test", how: "exited 1" } });
    expect(r.data.failing_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
    expect(r.data).not.toHaveProperty("flaky_tests");
  });

  // Test tiers (design 04-pre-push-gates, 2026-12-05): the merge check narrows the test command to the tests the
  // merged result's diff from the base reaches, plus the always-run list; other checks run whole.
  describe("with repo.test_selection", () => {
    const GRAPH = 'tests/x.test.ts\0import { x } from "../src/a/x.js";\n';
    const selecting = (changed: string[]): Selecting => ({ config: { hubs: [], always: ["tests/architecture/"], full: ["package.json"] }, changed, graph: GRAPH });

    it("runs the test command on the tests the merged diff reaches plus the always-run list, reading the diff after the merge, and records the selection", async () => {
      const r = await rerunRun({}, { selection: selecting(["src/a/x.ts"]) });
      expect(r.commands).toEqual(["npm ci", "npm test -- tests/x.test.ts tests/architecture/", "npm run lint"]);
      const merge = r.gitCalls.findIndex((g) => g.startsWith("merge "));
      const diff = r.gitCalls.findIndex((g) => g.startsWith("diff --name-only -z --no-renames ") && g.endsWith("...HEAD"));
      expect(diff).toBeGreaterThan(merge);
      expect(r.data).toMatchObject({ result: "green", test_selection: { full: false, files: ["tests/x.test.ts", "tests/architecture/"] } });
    });

    it("a merged result that changes a file on the full list runs the test command whole", async () => {
      const r = await rerunRun({}, { selection: selecting(["src/a/x.ts", "package.json"]) });
      expect(r.commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      expect(r.data).toMatchObject({ result: "green", test_selection: { full: true, reason: expect.stringContaining("package.json") } });
    });
  });

  // The batched full suite on main (design 03-risk) is a merge-check run with `full_suite`: no branch merged, the pinned
  // tip checked out, the test command whole whatever the selection, the UI check as the controller decided, and a
  // failing UI check not run again on the base (the tip is the base).
  describe("a full-suite run", () => {
    const TIP = "c".repeat(40);

    it("merges nothing, checks out its tip and runs the test command whole though the diff would narrow it", async () => {
      const r = await rerunRun({}, { full: { tip: TIP, ui: false }, selection: { config: { hubs: [], always: ["tests/architecture/"], full: [] }, changed: ["src/a/x.ts"], graph: "" } });
      expect(r.gitCalls.some((g) => g.startsWith("merge "))).toBe(false);
      expect(r.gitCalls).toContain(`-c core.hooksPath=/dev/null checkout --quiet --detach ${TIP}`);
      expect(r.commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      expect(r.data).toMatchObject({ result: "green" });
      expect(r.data).not.toHaveProperty("test_selection");
    });

    it("runs the UI check only when its input says so, and a failing one is red without a run on the base", async () => {
      expect((await rerunRun({}, { ui: true, full: { tip: TIP, ui: false } })).commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      const red = await rerunRun({ "npm run check:responsive": [{ exit: 1, out: "broken" }] }, { ui: true, full: { tip: TIP, ui: true } });
      expect(red.commands).toEqual(["npm ci", "npm test", "npm run lint", "npm run check:responsive"]);
      expect(red.outcome).toMatchObject({ data: { result: "red", why: "checks", command: "npm run check:responsive" } });
    });

    it("a tip that is not a full commit sha fails the run before any git call reaches it", async () => {
      const r = await rerunRun({}, { full: { tip: "--upload-pack=x", ui: false } });
      expect(r.outcome).toMatchObject({ status: "failed", error_code: "invalid_input" });
      expect(r.commands).toEqual([]);
    });
  });

  it("a failure naming no test file is not rerun and stays red", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 2, out: "Error: config not found\n" }] });
    expect(r.commands).toEqual(["npm ci", "npm test"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", command: "npm test", how: "exited 2", failing_tests: [] } });
  });

  it("a rerun that cannot start is red with the first failure", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts tests/b.test.ts": ["throw"] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", command: "npm test", how: "exited 1" } });
    expect(r.data.failing_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
  });

  // Gradle names a failed test `<class> > <method> FAILED`: the red result names it, and the rerun filters on its class.
  describe("a failing Gradle test", () => {
    const GRADLE = "> Task :test FAILED\n\ncom.example.CartTest > addsItem() FAILED\n    org.opentest4j.AssertionFailedError at CartTest.java:21\n"
      + "com.example.CartTest > removesItem() FAILED\nAppTest > greets() FAILED\n\nBUILD FAILED in 4s\n";
    const checks = [["./gradlew", "test"], ["npm", "run", "lint"]];
    const rerun = "./gradlew test --tests com.example.CartTest --tests AppTest";

    it("a failing rerun is red with why checks and failing_tests naming the tests", async () => {
      const r = await rerunRun({ "./gradlew test": [{ exit: 1, out: GRADLE }], [rerun]: [{ exit: 1, out: GRADLE }] }, { checks });
      expect(r.commands).toEqual(["npm ci", "./gradlew test", rerun]);
      expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "./gradlew test", how: "exited 1" } });
      expect(r.data.failing_tests).toEqual(["com.example.CartTest > addsItem()", "com.example.CartTest > removesItem()", "AppTest > greets()"]);
      // The implement loop the red result starts (merge_check_failed) lists the same names in its prompt.
      const prompt = renderMergeCheckFailure({ failing_tests: JSON.stringify(r.data.failing_tests), command: "./gradlew test", how: "exited 1" });
      expect(prompt).toContain("- com.example.CartTest > addsItem()\n- com.example.CartTest > removesItem()\n- AppTest > greets()");
    });

    it("a passing rerun of only its classes goes green and lists the tests as flaky", async () => {
      const r = await rerunRun({ "./gradlew test": [{ exit: 1, out: GRADLE }] }, { checks });
      expect(r.commands).toEqual(["npm ci", "./gradlew test", rerun, "npm run lint"]);
      expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
      expect(r.data.flaky_tests).toEqual(["com.example.CartTest > addsItem()", "com.example.CartTest > removesItem()", "AppTest > greets()"]);
    });
  });

  it("the install command and the UI check are not rerun, even when their output names a test file", async () => {
    const install = await rerunRun({ "npm ci": [{ exit: 1, out: FAIL }] });
    expect(install.commands).toEqual(["npm ci"]);
    expect(install.outcome).toMatchObject({ data: { result: "red", command: "npm ci" } });
    const ui = await rerunRun({ "npm run check:responsive": [{ exit: 1, out: FAIL }] }, { ui: true });
    // The UI check's one more run is on the base alone (after its install command), never a rerun of test files.
    expect(ui.commands).toEqual(["npm ci", "npm test", "npm run lint", "npm run check:responsive", "npm ci", "npm run check:responsive"]);
    expect(ui.outcome).toMatchObject({ data: { result: "red", command: "npm run check:responsive" } });
  });
});
