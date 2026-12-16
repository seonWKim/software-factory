// One rerun of failing test files in a merge-check run (fake sandbox).
// The test_selection, full-suite and Gradle groups are in merge-check-rerun-{selection,full-suite,gradle}.test.ts.

import { describe, expect, it } from "vitest";
import { FAIL, rerunRun } from "./helpers/merge-check-rerun.js";

// A failing check list whose output names failing test files reruns only those files once, with the same command
// (design §4). A passing rerun is green, listing the flaky tests, and the list goes on; a failing rerun, one that
// cannot start, or a failure naming no test file stays red with the first failure. The install command and the UI
// check are never rerun.
describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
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
