import { describe, expect, it } from "vitest";
import { doneCheckRound } from "../src/shared/checks.js";
import { config } from "./helpers/fakes/config.js";
import { commitFile, LINES, NEW_TEST, TESTS, manual, setup, testFile } from "./helpers/done-checks-fixture.js";

// Done-when checks in the implement run (design 04-pre-push-gates, RFC 0024 WP3 phase 2): the item's done checks run in
// the check round before push, after the check list; a failing one is a failed check, named by its done-when line.

describe("implement run: the item's done checks run before push", { timeout: 60_000 }, () => {
  it("a failing done check fails the run: the fix step and the retry's fix step get its done-when line and output", async () => {
    let tries = 0;
    const f = await setup({
      done_checks: [testFile(LINES[0]!), { line: LINES[1]!, command: TESTS.join(" ") }, manual(LINES[2]!)],
      implement: (wd) => commitFile(wd, NEW_TEST, "broken\n", "add the new test"),
      fix: (wd) => commitFile(wd, "src/a.txt", `a tried ${++tries}\n`, "a fix that does not fix"),
    });

    const [first] = await f.implementRuns();
    expect(first!.outcome).toMatchObject({ status: "failed", error_code: "checks_failed" });
    const outcome = first!.outcome as unknown as { detail: string; done_checks: unknown };
    expect(outcome.detail).toContain(`"${LINES[0]}"`);
    // The run created the file: its failure is its exit code, as before, never "does not exist".
    expect(outcome.detail).toContain("exited 1");
    expect(outcome.detail).not.toContain("does not exist");
    expect(outcome.done_checks).toEqual([
      { line: LINES[0], result: "fail", check: `${TESTS.join(" ")} ${NEW_TEST}` },
      { line: LINES[1], result: "pass", check: TESTS.join(" ") },
      { line: LINES[2], result: "manual", check: "a person looks at the page" },
    ]);
    // The controller keeps the lines' results on the state change it writes for the failed run (not its wip push's).
    const failedChange = (await f.store.listStateChanges(f.item.id)).find((c) => c.detail?.run_id === first!.id && c.detail?.error_code === "checks_failed");
    expect(JSON.parse(String(failedChange?.detail?.done_checks))).toEqual(outcome.done_checks);
    expect(f.fixSteps).toHaveLength(1);
    for (const want of [`the done-when line "${LINES[0]}"`, `FAIL  ${NEW_TEST} > checks the line`]) expect(f.fixSteps[0]!.prompt).toContain(want);

    // The retry (from the kept commits, no new agent step) runs the checks again; its one fix step gets the same line and output.
    f.clock.advance(f.cfg.retry_max_ms);
    await f.step();
    expect(f.fixSteps).toHaveLength(2);
    for (const want of [`the done-when line "${LINES[0]}"`, `FAIL  ${NEW_TEST} > checks the line`]) expect(f.fixSteps[1]!.prompt).toContain(want);
    expect((await f.implementRuns()).map((r) => r.outcome?.status)).toEqual(["failed", "failed"]);
  });

  it("passing checks: the run succeeds, the test file check runs only its file, each line's result is on the outcome", async () => {
    const f = await setup({
      done_checks: [testFile(LINES[0]!), { line: LINES[1]!, command: TESTS.join(" ") }, manual(LINES[2]!)],
      implement: (wd) => {
        commitFile(wd, NEW_TEST, "passes\n", "add the new test");
        commitFile(wd, "tests/other.test.ts", "broken\n", "a test no done check names");
      },
    });

    const [run] = await f.implementRuns();
    expect(run!.outcome).toMatchObject({ status: "succeeded" });
    expect(f.fixSteps).toHaveLength(0);
    // The check list's test command whole (no file), then the done check on its one file; the command check runs no second time.
    expect(f.testRuns()).toEqual([[], [NEW_TEST]]);
    expect((run!.outcome as { data: Record<string, unknown> }).data.done_checks).toEqual([
      { line: LINES[0], result: "pass", check: `${TESTS.join(" ")} ${NEW_TEST}` },
      { line: LINES[1], result: "pass", check: TESTS.join(" ") },
      { line: LINES[2], result: "manual", check: "a person looks at the page" },
    ]);
    const implemented = (await f.store.listStateChanges(f.item.id)).find((c) => c.reason === "implemented");
    expect(JSON.parse(String(implemented?.detail?.done_checks))).toEqual((run!.outcome as { data: Record<string, unknown> }).data.done_checks);
    expect(f.broker.prBody()).toContain(`Not run, a person checks it: "${LINES[2]}" (a person looks at the page)`);
  });
});

// A test file done check with a Gradle test command (design 04-gate-commands): the file becomes a class filter.
describe("doneCheckRound with a Gradle test command", () => {
  it("a test file check runs a `--tests \"*.<BaseName>\"` filter, not the raw path", () => {
    const gradle = { ...config.repo, test_command: ["./gradlew", "--offline", "test"], check_commands: [["./gradlew", "--offline", "test"]] };
    const java = "src/test/java/com/acme/FooTest.java";
    const d = doneCheckRound(gradle, [testFile("a", java)]);
    expect(d.commands).toContainEqual(["./gradlew", "--offline", "test", "--tests", "*.FooTest"]);
    expect(d.commands.flatMap((c) => ("argv" in c ? c.argv : c))).not.toContain(java);
    const results = [true, false].map((ok, k) => ({ command: [`c${k}`], ok, how: ok ? "passed" : "exited 1", tail: "" }));
    expect(d.testFile({ results, failed: results[1]! })).toBe(java);
  });
});
