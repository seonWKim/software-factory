import { describe, expect, it } from "vitest";
import { checkCommands, doneCheckRound } from "../src/shared/checks.js";
import { type CheckRound } from "../src/shared/checks.js";
import { config } from "./helpers/fakes/config.js";
import { NEW_TEST, manual, testFile } from "./helpers/done-checks-fixture.js";

describe("doneCheckRound", () => {
  const repo = { ...config.repo, test_command: ["npm", "test"], check_commands: [["npm", "run", "typecheck"], ["npm", "test"]] };
  const ran = (oks: boolean[]): CheckRound => {
    const results = oks.map((ok, i) => ({ command: [`c${i}`], ok, how: ok ? "passed" : "exited 1", tail: "" }));
    return { results, failed: results.find((r) => !r.ok) ?? null };
  };

  it("null done_checks: the check list as it is, nothing marked and no results", () => {
    const d = doneCheckRound(repo, null);
    expect(d.commands).toEqual(checkCommands(repo));
    const round = d.mark(ran([true, false]));
    expect(round.results.map((r) => r.lines)).toEqual([undefined, undefined]);
    expect(d.results(round)).toBeUndefined();
  });

  it("a test file check is the test command on that file after the list; a manual line adds nothing", () => {
    const d = doneCheckRound(repo, [testFile("a"), manual("b"), { line: "c", command: "npm run typecheck" }, testFile("d")]);
    expect(d.commands).toEqual([["npm", "run", "typecheck"], ["npm", "test"], ["npm", "test", "--", NEW_TEST]]);
    // Two lines on one test file share its one command.
    expect(d.mark(ran([true, true, false])).results.map((r) => r.lines)).toEqual([["c"], undefined, ["a", "d"]]);
  });

  it("a line whose command never ran, because an earlier one failed first, is not_run", () => {
    const d = doneCheckRound(repo, [{ line: "a", command: "npm run typecheck" }, testFile("b")]);
    expect(d.results(ran([false]))!.map((r) => r.result)).toEqual(["fail", "not_run"]);
  });

  it("a failed test file check on a file the branch lacks says it does not exist, with the closest file; a present one keeps its exit code", () => {
    const d = doneCheckRound(repo, [testFile("a", "tests/table-docs.test.ts")]);
    const failed = d.missing(ran([true, true, false]), ["tests/data-table-docs.test.ts"]).failed!;
    expect(failed).toMatchObject({ how: "the check names tests/table-docs.test.ts, which does not exist", missing: { file: "tests/table-docs.test.ts", closest: "tests/data-table-docs.test.ts" } });
    expect(d.missing(ran([true, true, false]), ["tests/table-docs.test.ts"]).failed).toMatchObject({ how: "exited 1" });
    expect(d.missing(ran([true, true, false]), ["tests/table-docs.test.ts"]).failed).not.toHaveProperty("missing");
    // A failure of a command that is not a test file check names no file.
    expect(d.testFile(ran([true, false]))).toBeNull();
    expect(d.missing(ran([true, false]), []).failed).toMatchObject({ how: "exited 1" });
  });
});
