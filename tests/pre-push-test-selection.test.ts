import { describe, expect, it } from "vitest";
import { TYPECHECK, commitFile, removeFile, setup } from "./helpers/pre-push-harness.js";

// Test selection (design 04-pre-push-gates, test tiers, 2026-12-05): with repo.test_selection, only the check equal to
// repo.test_command runs on the test files the round's own diff reaches, plus the always-run list; a change to a
// global file on the full list runs it whole. No learned mode: every build narrows.
describe("implement run: test selection before push", { timeout: 60_000 }, () => {
  const TESTS = ["sh", "-c", "exit 0", "tests"];
  const base = {
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": "export const c = 1;\n",
    "tests/b.test.ts": 'import { b } from "../src/b.js";\n',
    "tests/c.test.ts": 'import { c } from "../src/c.js";\n',
    "tests/always.test.ts": "\n",
  };
  const selection = { hubs: [], always: ["tests/always.test.ts"], full: ["src/global.json"] };

  it("each round narrows only the test command to the files its own diff reaches, and logs the selection first", async () => {
    const f = await setup({
      base, checks: [TYPECHECK, TESTS], repo: { test_command: TESTS, test_selection: selection },
      implement: (wd) => {
        commitFile(wd, "src/b.ts", "export const b = 2;\n", "change b");
        commitFile(wd, "src/type-error.txt", "broken\n", "add a fault");
      },
      fix: (wd) => {
        removeFile(wd, "src/type-error.txt", "fix: remove the fault");
        commitFile(wd, "src/c.ts", "export const c = 2;\n", "change c");
      },
    });
    const item = await f.approveAndImplement();
    expect(item.stage).toBe("REVIEW");
    const ran = f.checkExecs().map((e) => e.cmd);
    // Round one stops at the typecheck, which runs whole; round two's diff (src/a.txt, src/b.ts, src/c.ts) also reaches tests/c.test.ts.
    expect(ran).toEqual([TYPECHECK.join(" "), TYPECHECK.join(" "), "sh -c exit 0 tests tests/b.test.ts tests/c.test.ts tests/always.test.ts"]);
    const run = (await f.implementRuns(item.id))[0]!;
    const logged = f.log.lines.filter((l) => l.msg.startsWith("test selection: "));
    expect(logged.map((l) => l.msg)).toEqual([
      "test selection: 2 files, 1 reaching the 3 changed files, plus 1 always-run: tests/b.test.ts tests/always.test.ts",
      "test selection: 3 files, 2 reaching the 3 changed files, plus 1 always-run: tests/b.test.ts tests/c.test.ts tests/always.test.ts",
    ]);
    expect(logged.every((l) => l.fields?.run_id === run.id)).toBe(true);
    expect(run.outcome).toMatchObject({ status: "succeeded", data: { test_selection: { full: false, files: ["tests/b.test.ts", "tests/c.test.ts", "tests/always.test.ts"] } } });
  });

  it("a change to a file on the full list runs the test command whole, and the run records why", async () => {
    const f = await setup({
      base, checks: [TESTS], repo: { test_command: TESTS, test_selection: selection },
      implement: (wd) => commitFile(wd, "src/global.json", "{}\n", "change a global file"),
    });
    const item = await f.approveAndImplement();
    expect(item.stage).toBe("REVIEW");
    expect(f.checkExecs().map((e) => e.cmd)).toEqual(["sh -c exit 0 tests"]);
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "succeeded", data: { test_selection: { full: true, files: [], reason: expect.stringContaining("src/global.json") } } });
  });

  it("without repo.test_selection the test command runs whole, and nothing is logged", async () => {
    const f = await setup({ base, checks: [TYPECHECK, TESTS], repo: { test_command: TESTS } });
    await f.approveAndImplement();
    expect(f.checkExecs().map((e) => e.cmd)).toEqual([TYPECHECK.join(" "), "sh -c exit 0 tests"]);
    expect(f.log.lines.some((l) => l.msg.startsWith("test selection"))).toBe(false);
  });
});
