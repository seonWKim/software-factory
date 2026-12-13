import { describe, expect, it } from "vitest";
import { FLAKY_TEST, flakyTests } from "../src/core/failure-groups.js";
import { LINT, TYPECHECK, commitFile, fixBy, setup } from "./helpers/pre-push-harness.js";

// The second try (design 04-pre-push-tests, decided 2026-12-12): the failing test files of an implement run's first
// failed check run again alone, once, before any fix step; a pass goes on and is recorded, anything else is fixed.

const FILE = "tests/slow.test.ts";
const TEST = `${FILE} > times out`;
const BROKEN = "src/broken.txt";

/** A test command that fails on the whole list, printing `say`, and passes on one file alone unless `src/broken.txt` is there. */
const slow = (name: string, say: string, exit = "exit 1"): string[] =>
  ["sh", "-c", `if [ $# -ne 1 ] && [ ! -f src/fixed.txt ] || [ -f ${BROKEN} ]; then printf '${say}'; ${exit}; fi`, name];
const SLOW = slow("slow", ` FAIL  ${TEST}\\n`);
const text = (argv: readonly string[], ...files: string[]) => [...argv, ...files].join(" ");
const fixed = (wd: string) => {
  for (const dir of ["", "src/"]) commitFile(wd, `${dir}src/fixed.txt`, "x\n", "fix"); // from the run folder, and from a check's folder src/
};

type Fixture = Awaited<ReturnType<typeof setup>>;
async function implemented(f: Fixture) {
  const item = await f.approveAndImplement();
  const run = (await f.implementRuns(item.id))[0]!;
  return { run, data: run.outcome?.status === "succeeded" ? run.outcome.data : {}, ran: f.checkExecs().map((e) => e.cmd) };
}

// Real git clone/push work per test, as in tests/pre-push-checks.test.ts.
describe("implement run: a failed test file gets a second try before the fix step", { timeout: 60_000 }, () => {
  it("a file that passes alone starts no fix step: the rest of the list runs, the branch is pushed and the test is recorded", async () => {
    const f = await setup({ checks: [TYPECHECK, SLOW, LINT], done_checks: [{ line: "a changes", command: text(LINT) }] });
    const { run, data, ran } = await implemented(f);
    expect(f.fixSteps).toHaveLength(0);
    // Only the failed file again, then only the command after it.
    expect(ran).toEqual([text(TYPECHECK), text(SLOW), text(SLOW, FILE), text(LINT)]);
    expect(data).toMatchObject({ pr_pending: true, flaky_tests: [TEST], done_checks: [{ line: "a changes", result: "pass" }] });
    expect(f.broker.prBody()).toContain(`Checked before push: \`${text(SLOW)}\` passed on a second try\n`);
    // The improve report's reader finds it.
    expect(flakyTests([run])).toEqual([{ error_code: FLAKY_TEST, detail: TEST, run_ids: [run.id], work_item_ids: [run.work_item_id] }]);
  });

  it("a selection's other test files do not run again with the failed one", async () => {
    const f = await setup({ checks: [SLOW], repo: { test_command: SLOW, test_selection: { hubs: [], always: ["tests/x/", "tests/y/"], full: [] } } });
    const { data, ran } = await implemented(f);
    expect(ran).toEqual([text(SLOW, "tests/x/", "tests/y/"), text(SLOW, FILE)]);
    expect(data).toMatchObject({ flaky_tests: [TEST] });
  });

  it("a file that fails twice starts the fix step, which names the failed file to run; nothing is recorded", async () => {
    const f = await setup({ checks: [SLOW], implement: (wd) => commitFile(wd, BROKEN, "x\n", "break"), fix: (wd, s) => { fixBy(BROKEN)(wd, s); fixed(wd); } });
    const { data, ran } = await implemented(f);
    expect(ran).toEqual([text(SLOW), text(SLOW, FILE), text(SLOW)]);
    expect(f.fixSteps).toHaveLength(1);
    expect(f.fixSteps[0]!.prompt).toContain(`run only the failed test files yourself to confirm, \`${text(SLOW, FILE)}\``);
    expect(data).toMatchObject({ pr_pending: true });
    expect(data).not.toHaveProperty("flaky_tests");
  });

  it("at most one second try per run: a later command's failing file goes to the fix step", async () => {
    const OTHER = slow("other", " FAIL  tests/other.test.ts > times out\\n");
    const f = await setup({ checks: [SLOW, OTHER], fix: fixed });
    const { data, ran } = await implemented(f);
    expect(ran).toEqual([text(SLOW), text(SLOW, FILE), text(OTHER), text(SLOW), text(OTHER)]);
    expect(f.fixSteps).toHaveLength(1);
    expect(data).toMatchObject({ flaky_tests: [TEST] });
  });

  const six = Array.from({ length: 6 }, (_, i) => ` FAIL  tests/t${i}.test.ts > case\\n`).join("");
  for (const c of [
    { name: "a file the change itself edited", checks: slow("own", " FAIL  src/own.test.ts > case\\n"), edit: "src/own.test.ts" },
    { name: "a file the change edited, named from its check's folder", checks: slow("own-dir", " FAIL  own.test.ts > case\\n"), dir: "src", edit: "src/own.test.ts" },
    { name: "more than 5 failed files", checks: slow("six", six) },
    { name: "a failed file the output does not name", checks: slow("unnamed", ` FAIL  ${TEST}\\n Test Files  2 failed | 3 passed (5)\\n`) },
    { name: "a command that was killed before it ended", checks: slow("killed", ` FAIL  ${TEST}\\n`, "kill -9 $$") },
  ]) {
    it(`no second try for ${c.name}: the fix step starts at once`, async () => {
      const f = await setup({ checks: [c.dir ? { dir: c.dir, argv: c.checks } : c.checks], implement: (wd) => c.edit && commitFile(wd, c.edit, "x\n", "edit the test"), fix: fixed });
      const { data, ran } = await implemented(f);
      expect(ran).toEqual([text(c.checks), text(c.checks)]);
      expect(f.fixSteps).toHaveLength(1);
      expect(f.fixSteps[0]!.prompt).toContain("run only the failed test files yourself to confirm");
      expect(data).not.toHaveProperty("flaky_tests");
    });
  }

  it("five failed files still get the second try, all in one command", async () => {
    const files = Array.from({ length: 5 }, (_, i) => `tests/t${i}.test.ts`);
    const FIVE = ["sh", "-c", `if [ $# -eq 0 ]; then printf '${files.map((x) => ` FAIL  ${x} > case\\n`).join("")}'; exit 1; fi`, "five"];
    const f = await setup({ checks: [FIVE] });
    const { data, ran } = await implemented(f);
    expect(ran).toEqual([text(FIVE), text(FIVE, ...files)]);
    expect(f.fixSteps).toHaveLength(0);
    expect(data).toMatchObject({ flaky_tests: files.map((x) => `${x} > case`) });
  });
});
