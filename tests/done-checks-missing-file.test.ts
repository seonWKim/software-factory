import { describe, expect, it } from "vitest";
import { git } from "./helpers/git-fixture.js";
import { EXISTING, LINES, changeA, manual, setup, testFile } from "./helpers/done-checks-fixture.js";

// A test file check on a file that does not exist (design 04-triage and 04-pre-push-gates, 2026-11-24): triage sends a
// missing, unmarked name back once and never swaps it; a missing file the run did not create fails with "does not exist".
describe("a done check on a missing test file", { timeout: 60_000 }, () => {
  it("triage sends a missing, unmarked test file back once, never swapped for a close one, and fails when it is still named", async () => {
    const f = await setup({ done_checks: [testFile(LINES[0]!, "tests/table-docs.test.ts"), manual(LINES[1]!), manual(LINES[2]!)], implement: changeA });
    const triage = (await f.store.listRuns(f.item.id)).find((r) => r.kind === "triage");
    expect(triage!.outcome).toMatchObject({ status: "failed", error_code: "invalid_output" });
    expect((triage!.outcome as unknown as { detail: string }).detail).toContain("not marked new: true: tests/table-docs.test.ts");
    expect(f.item.done_checks).toBeNull();
    expect(await f.implementRuns()).toEqual([]);
  });

  it("a missing file the run did not create fails with its own outcome, and the fix step names no file when none is close", async () => {
    const f = await setup({ done_checks: [testFile(LINES[0]!, "tests/zzz.test.ts", true), manual(LINES[1]!), manual(LINES[2]!)], implement: changeA });
    const [first] = await f.implementRuns();
    expect(first!.outcome).toMatchObject({ status: "failed", error_code: "checks_failed" });
    const detail = (first!.outcome as unknown as { detail: string }).detail;
    expect(detail).toContain("the check names tests/zzz.test.ts, which does not exist");
    expect(detail).not.toContain("exited 1");
    expect(f.fixSteps[0]!.prompt).toContain("failed (the check names tests/zzz.test.ts, which does not exist)");
    expect(f.fixSteps[0]!.prompt).toContain("The test file `tests/zzz.test.ts` does not exist on this branch");
    expect(f.fixSteps[0]!.prompt).not.toContain("closest existing test file");
  });

  it("the fix step suggests the closest existing test file by name", async () => {
    const gone = EXISTING[0]!;
    const f = await setup({
      done_checks: [testFile(LINES[0]!, gone), manual(LINES[1]!), manual(LINES[2]!)],
      implement: (wd) => { git(wd, "rm", "--quiet", "--", gone); git(wd, "commit", "--quiet", "-m", "drop it"); },
    });
    const [first] = await f.implementRuns();
    expect((first!.outcome as unknown as { detail: string }).detail).toContain(`the check names ${gone}, which does not exist`);
    expect(f.fixSteps[0]!.prompt).toContain(`The closest existing test file by name is \`${EXISTING[1]}\``);
  });
});
