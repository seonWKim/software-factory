import { describe, expect, it } from "vitest";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import { runComments } from "./helpers/fakes/config.js";
import { git } from "./helpers/git-fixture.js";
import { CHECKS, LINT, SQLITE, TYPECHECK, commitFile, failsWhile, fixBy, removeFile, setup } from "./helpers/pre-push-harness.js";

// The pre-push checks (design §4, decided 2026-11-03): an implement run runs repo.check_commands after sync and
// the scope, size and floor gates, before any handoff row or push. A check that fails gets one fix step in the same run.

// Real git clone/push work per test: 2–5s each alone, more under a full parallel run, so 60 s.
describe("implement run: checks before push, one fix step per check", { timeout: 60_000 }, () => {
  it("the fix step lists the failing tests before the output tail", async () => {
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "broken\n", "add a fault"),
      fix: fixBy("src/sqlite-fail.txt"),
    });
    await f.approveAndImplement();
    const prompt = f.fixSteps[0]!.prompt;
    const listed = prompt.indexOf("Failing tests:");
    expect(listed).toBeGreaterThan(-1);
    expect(prompt.slice(listed)).toContain("- `tests/store-contract.test.ts > sqlite > claims a run`");
    expect(listed).toBeLessThan(prompt.lastIndexOf("FAIL tests/store-contract.test.ts"));
  });

  for (const c of [
    { name: "a typecheck failure", file: "src/type-error.txt", cmd: TYPECHECK, say: "error TS2322" },
    { name: "a SQLite test failure", file: "src/sqlite-fail.txt", cmd: SQLITE, say: "FAIL tests/store-contract.test.ts > sqlite" },
    { name: "a lint failure", file: "src/lint-fail.txt", cmd: LINT, say: "error no-unused-vars" },
  ]) {
    it(`${c.name}: no push before the fix; the fix step gets the command and the output tail; the fixed branch is pushed`, async () => {
      const f = await setup({
        implement: (wd) => commitFile(wd, c.file, "broken\n", "add a fault"),
        fix: (wd, s) => {
          // Nothing was pushed while the fix step ran.
          expect(f.broker.pushes()).toEqual([]);
          expect(s.prompt).toContain(`\`${c.cmd.join(" ")}\` failed`);
          fixBy(c.file)(wd, s);
        },
      });
      const item = await f.approveAndImplement();

      expect(f.fixSteps).toHaveLength(1);
      const prompt = f.fixSteps[0]!.prompt;
      expect(prompt).toContain(c.say);
      expect(prompt).toContain("This is the only fix step in this run");
      // Same tools and writable git dir as the merge step; the implement prompt.
      expect(f.fixSteps[0]!.system_prompt).toBe("I");
      expect(f.fixSteps[0]!.writable_paths).toHaveLength(1);
      expect(f.fixSteps[0]!.writable_paths[0]).toMatch(/[/]\.worktrees[/]sbx_[^/]+[/]\.git$/);

      expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
      const branch = `refs/heads/factory/${item.id}`;
      expect(git(f.origin, "log", "-1", "--format=%s", branch)).toBe(`fix: remove ${c.file}`);
      expect(f.broker.pushes()).toEqual([`factory/${item.id}`]);
      // Handoffs and the commit count include the fix commit.
      const handoffs = await f.store.listHandoffs(item.id);
      expect(handoffs.map((h) => h.worked_on)).toEqual(["implementer edits a (1)", "add a fault", `fix: remove ${c.file}`]);
      const run = (await f.implementRuns(item.id))[0]!;
      expect(run.outcome).toMatchObject({ status: "succeeded", data: { commits: 3, pr_pending: true } });
      // The whole list ran again after the fix: every command once more, in order.
      const ran = f.checkExecs().map((e) => e.cmd);
      const failedAt = CHECKS.findIndex((x) => x === c.cmd);
      // The failing test file ran once more alone before the fix step (tests/implement-checks-second-try.test.ts).
      const alone = c.cmd === SQLITE ? [[...SQLITE, "tests/store-contract.test.ts"]] : [];
      expect(ran).toEqual([...CHECKS.slice(0, failedAt + 1), ...alone, ...CHECKS].map((x) => x.join(" ")));
      expect(f.broker.prBody()).toContain(`Checked before push: \`${c.cmd.join(" ")}\` passed (after one fix step)`);
    });
  }

  it("a failing test command: the fix step is told to run only the failed test files, not the whole command", async () => {
    const f = await setup({
      repo: { test_command: SQLITE },
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "broken\n", "add a fault"),
      fix: fixBy("src/sqlite-fail.txt"),
    });
    await f.approveAndImplement();
    const prompt = f.fixSteps[0]!.prompt;
    expect(prompt).toContain(`run only the failed test files yourself to confirm, \`${SQLITE.join(" ")} tests/store-contract.test.ts\`, never the whole test command`);
    expect(prompt).not.toContain(`run \`${SQLITE.join(" ")}\` yourself`);
  });

  it("any other failing command: the fix step still names it and tells the agent to run it", async () => {
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/lint-fail.txt", "broken\n", "add a fault"),
      fix: fixBy("src/lint-fail.txt"),
    });
    await f.approveAndImplement();
    const prompt = f.fixSteps[0]!.prompt;
    expect(prompt).toContain(`run \`${LINT.join(" ")}\` yourself to confirm`);
    expect(prompt).not.toContain("never the whole test command");
  });

  it("a successful run's PR body has a 'Checked before push' line per command, with its result", async () => {
    const f = await setup();
    await f.approveAndImplement();
    expect(f.fixSteps).toHaveLength(0);
    const body = f.broker.prBody();
    for (const c of CHECKS) expect(body).toContain(`Checked before push: \`${c.join(" ")}\` passed\n`);
    expect(body).not.toContain("skipped");
    expect(body.indexOf("Checked before push")).toBeLessThan(body.indexOf("Closes #5"));
  });

  it("a second failure after the fix step fails the run with checks_failed: no push, no PR, no handoff rows, one comment", async () => {
    let fixes = 0;
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "broken\n", "add a fault"),
      fix: (wd) => commitFile(wd, "src/a.txt", `a tried ${++fixes}\n`, "a fix that does not fix"),
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;

    // The failing test file passes on the base, so the run grants it and fixes once more (design 04-pre-push-gates, 2026-12-05); the failure after that stays.
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "checks_failed", infra: false });
    expect(f.fixSteps).toHaveLength(2);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    expect(f.broker.names()).not.toContain("forge.open_change");
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
    expect(f.broker.names()).not.toContain("github.comment");
    const comments = (await runComments(f.store, item.id)).filter((c) => c.marker.includes("factory:checks:"));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.marker).toBe(`<!-- factory:checks:${run.id} -->`);
    expect(comments[0]!.body).toContain(`\`${SQLITE.join(" ")}\``);
    expect(comments[0]!.number).toBe(5);
    // The failing test file ran again on the base commit after each failed round, and passed there.
    const rerun = `${SQLITE.join(" ")} tests/store-contract.test.ts`;
    expect(f.checkExecs().filter((e) => e.cwd === ".factory-base").map((e) => e.cmd)).toEqual([rerun, rerun]);
  });

  it("a later check that the first failure hid gets its own fix step, and the fixed branch is pushed", async () => {
    let fixes = 0;
    const f = await setup({
      implement: (wd) => { commitFile(wd, "src/type-error.txt", "broken\n", "a type fault"); commitFile(wd, "src/lint-fail.txt", "broken\n", "a lint fault"); },
      fix: (wd) => removeFile(wd, fixes++ === 0 ? "src/type-error.txt" : "src/lint-fail.txt", "fix the named check"),
    });
    const item = await f.approveAndImplement();
    expect((await f.implementRuns(item.id))[0]!.outcome).toMatchObject({ status: "succeeded" });
    expect(f.fixSteps).toHaveLength(2);
    expect(f.fixSteps[1]!.prompt).toContain(LINT.join(" "));
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(true);
  });

  it("a check that fails again after its own fix step gets no second one", async () => {
    let fixes = 0;
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/lint-fail.txt", "broken\n", "a lint fault"),
      fix: (wd) => commitFile(wd, "src/a.txt", `a tried ${++fixes}\n`, "a fix that does not fix"),
    });
    const item = await f.approveAndImplement();
    expect((await f.implementRuns(item.id))[0]!.outcome).toMatchObject({ status: "failed", error_code: "checks_failed" });
    expect(f.fixSteps).toHaveLength(1);
  });

  it("a test file that fails on the base commit too gives checks_env: rerun in a clean base worktree, removed after", async () => {
    const FLAKY = ["sh", "-c", "echo ' FAIL  tests/flaky.test.ts > times out'; echo \"a is: $(cat src/a.txt)\"; exit 1", "flaky"];
    const f = await setup({ checks: [FLAKY], fix: () => undefined });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "checks_env", wip: { branch: `factory/wip/${item.id}/${run.id}` } });
    const onBase = f.checkExecs().filter((e) => e.cwd === ".factory-base");
    expect(onBase.map((e) => e.cmd)).toEqual([`${FLAKY.join(" ")} tests/flaky.test.ts`]);
    // The base commit's file, not the branch's edit.
    expect(onBase[0]!.stdout).toContain("a is: a\n");
    const gitCalls = f.sandbox.execs.map((e) => e.cmd);
    const add = gitCalls.findIndex((c) => c.includes("worktree add --quiet --detach .factory-base"));
    expect(gitCalls.slice(add).some((c) => c.includes("worktree remove --force .factory-base"))).toBe(true);
    const comments = (await runComments(f.store, item.id)).filter((c) => c.marker.includes("factory:checks:"));
    expect(comments.map((c) => c.marker)).toEqual([`<!-- factory:checks:${run.id} -->`]);
    expect(comments[0]!.body).toContain("`tests/flaky.test.ts`");
    expect(f.broker.pushes()).toEqual([`factory/wip/${item.id}/${run.id}`]);
  });

  it("a folder check's base rerun runs in that folder of the base worktree, and the comment names the folder", async () => {
    const FLAKY = ["sh", "-c", "echo ' FAIL  tests/flaky.test.ts > times out'; echo \"a is: $(cat a.txt)\"; exit 1", "flaky"];
    const f = await setup({ checks: [{ dir: "src", argv: FLAKY }], fix: () => undefined });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "checks_env" });
    const onBase = f.checkExecs().filter((e) => e.cwd === ".factory-base/src");
    expect(onBase.map((e) => e.cmd)).toEqual([`${FLAKY.join(" ")} tests/flaky.test.ts`]);
    expect(onBase[0]!.stdout).toContain("a is: a\n");
    const comments = (await runComments(f.store, item.id)).filter((c) => c.marker.includes("factory:checks:"));
    expect(comments[0]!.body).toContain(`\`${FLAKY.join(" ")} (in src/)\``);
  });

  it("the checks_failed detail names the failing vitest tests as file > name, at most 10; the output tail keeps the FAIL lines", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `tests/t${i + 1}.test.ts > case ${i + 1}`);
    const fixture = [
      " RUN  v4.1.12 /w",
      "",
      " ❯ tests/t1.test.ts (2 tests | 1 failed) 4ms",
      "",
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 12 ⎯⎯⎯⎯⎯⎯⎯",
      "",
      ...names.flatMap((n) => [` FAIL  ${n}`, "AssertionError: expected 1 to be 2", ""]),
      " Test Files  12 failed (12)",
      "      Tests  12 failed | 1 passed (13)",
    ].join("\n");
    const VITEST = ["sh", "-c", "if [ -f src/vitest.txt ]; then cat src/vitest.txt; exit 1; fi", "vitest"];
    const f = await setup({
      checks: [VITEST],
      implement: (wd) => commitFile(wd, "src/vitest.txt", `${fixture}\n`, "add failing tests"),
      fix: () => undefined,
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "checks_failed" });
    if (run.outcome?.status !== "failed") throw new Error("expected a failed run");
    const detail = run.outcome.detail;
    expect(detail).toContain(`\`${VITEST.join(" ")}\` exited 1 after one fix step`);
    expect(detail).toContain("failing tests: ");
    let at = -1;
    for (const n of names.slice(0, 10)) {
      const i = detail.indexOf(n);
      expect(i, n).toBeGreaterThan(at);
      at = i;
    }
    for (const n of names.slice(10)) expect(detail).not.toContain(n);
    // The output tail is kept as before, with vitest's FAIL summary lines.
    expect(run.outcome.output_tail).toContain(` FAIL  ${names[11]}`);
    expect(run.outcome.output_tail).toContain("Tests  12 failed | 1 passed (13)");
  });

  it("with a long check command, the detail and the comment lead with the failing tests and the fix step's reason; only the detail cuts the command", async () => {
    // `npm test -- <~120 files>` as on wi_c4ce260a: the command alone is longer than the detail's 500 characters.
    const files = Array.from({ length: 120 }, (_, i) => `tests/suite-${i + 1}.test.ts`);
    const names = ["tests/chat-agent-tools.test.ts > lists the tools", "tests/chat-agent-tools.test.ts > runs a tool"];
    const LONG = ["sh", "-c", `if [ -f src/long-fail.txt ]; then ${names.map((n) => `echo ' FAIL  ${n}'`).join("; ")}; exit 1; fi`, "npm-test", ...files];
    const reason = "tests/chat-agent-tools.test.ts pins the old tool list and is outside the allowed paths";
    const f = await setup({
      checks: [LONG],
      implement: (wd) => commitFile(wd, "src/long-fail.txt", "broken\n", "add a fault"),
      fix: () => ({ output: { needs_human: { reason, question: "allow it?", paths: ["tests/chat-agent-tools.test.ts"] } } }),
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "checks_failed" });
    if (run.outcome?.status !== "failed") throw new Error("expected a failed run");
    const detail = run.outcome.detail;
    const cmd = LONG.join(" ");
    expect(detail.startsWith(`failing tests: ${names.join(", ")}; the fix step said: ${reason}; \``)).toBe(true);
    expect(detail).toContain(`\`${cmd.slice(0, 119)}…\` exited 1 after one fix step`);
    expect(detail).not.toContain(files.at(-1)!);
    const [comment] = (await runComments(f.store, item.id)).filter((c) => c.marker.includes("factory:checks:"));
    const body = comment!.body;
    const heading = "## Factory pre-push checks: push blocked\n\n";
    expect(body.startsWith(`${heading}Failing tests:\n\n${names.map((n) => `- \`${n}\``).join("\n")}\n\nThe fix step said: ${reason}\n\n`)).toBe(true);
    expect(body).toContain(`\`${cmd}\``);
  });

  it("a failing test name the egress scan flags makes the outcome egress_blocked, as for any other detail", async () => {
    const token = `ghp_${"C".repeat(36)}`;
    const f = await setup({
      checks: [["sh", "-c", "if [ -f src/leak.txt ]; then cat src/leak.txt; exit 1; fi", "leaky"]],
      implement: (wd) => commitFile(wd, "src/leak.txt", ` FAIL  tests/leak.test.ts > reads ${token}\n`, "add a fault"),
      fix: () => undefined,
      scanner: new PatternEgressScanner(async () => []),
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "egress_blocked" });
    expect(JSON.stringify(run.outcome)).not.toContain(token);
  });

  it("the failed run keeps its commits on a wip branch, and the retry starts from them", async () => {
    let fixes = 0;
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "broken\n", "add a fault"),
      // The first run's two fixes (the second after the in-run grant) do not fix; the retry's does.
      fix: (wd) => (++fixes <= 2 ? commitFile(wd, "src/a.txt", `a tried ${fixes}\n`, "a fix that does not fix") : fixBy("src/sqlite-fail.txt")(wd, {} as AgentRunSpec)),
    });
    const item = await f.approveAndImplement();
    const [first] = await f.implementRuns(item.id);
    const wipBranch = `factory/wip/${item.id}/${first!.id}`;
    expect(first!.outcome).toMatchObject({ status: "failed", error_code: "checks_failed", wip: { branch: wipBranch, commits: 4 } });
    const wipHead = git(f.origin, "rev-parse", `refs/heads/${wipBranch}`);
    expect(first!.outcome).toMatchObject({ wip: { head: wipHead } });
    expect(f.broker.pushes()).toEqual([wipBranch]);

    // The controller retries it (a task failure, under max_attempts), with the wip ref.
    const retry = (await f.implementRuns(item.id))[1]!;
    expect(retry).toMatchObject({ status: "queued", input: { wip: { branch: wipBranch, head: wipHead } } });
    f.clock.advance(f.cfg.retry_max_ms);
    await f.step();

    const done = (await f.implementRuns(item.id))[1]!;
    expect(done.outcome).toMatchObject({ status: "succeeded", data: { pr_pending: true } });
    expect(f.implementCount()).toBe(1); // no new implement agent: the retry started from the kept commits
    const branch = `refs/heads/factory/${item.id}`;
    git(f.origin, "merge-base", "--is-ancestor", wipHead, branch);
    expect(git(f.origin, "log", "-1", "--format=%s", branch)).toBe("fix: remove src/sqlite-fail.txt");
    expect((await f.store.listHandoffs(item.id)).map((h) => h.worked_on)).toEqual([
      "implementer edits a (1)", "add a fault", "a fix that does not fix", "a fix that does not fix", "fix: remove src/sqlite-fail.txt",
    ]);
  });

  it("a check that cannot start its tools fails at once as infra (toolchain_missing): no fix step, the commits kept", async () => {
    const TOOLS = failsWhile(
      "tests", "src/a.txt", 'Error: Cannot find module "/w/node_modules/typescript/bin/tsc"',
    );
    const f = await setup({ checks: [TOOLS] });
    const item = await f.approveAndImplement();
    const [run] = await f.implementRuns(item.id);
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: "toolchain_missing", infra: true, wip: { branch: `factory/wip/${item.id}/${run!.id}` } });
    expect(run!.outcome?.status === "failed" && run!.outcome.detail).toContain('Cannot find module "/w/node_modules/typescript/bin/tsc"');
    expect(f.fixSteps).toHaveLength(0);
    expect(f.broker.names()).not.toContain("forge.open_change");
  });

  it("a check that cannot find the JDK fails at once as infra (toolchain_missing): no fix step, no attempt spent", async () => {
    const JDK = failsWhile("tests", "src/a.txt", "ERROR: JAVA_HOME is not set and no 'java' command could be found in your PATH.");
    const f = await setup({ checks: [JDK] });
    const item = await f.approveAndImplement();
    const [run] = await f.implementRuns(item.id);
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: "toolchain_missing", infra: true });
    expect(run!.outcome?.status === "failed" && run!.outcome.detail).toContain("JAVA_HOME is not set");
    expect(f.fixSteps).toHaveLength(0);
  });

  it("a check that fails with a too-old JDK fails as toolchain_missing: no fix step", async () => {
    const OLD = failsWhile("tests", "src/a.txt", "java.lang.UnsupportedClassVersionError: Foo has been compiled by a more recent version");
    const f = await setup({ checks: [OLD] });
    const item = await f.approveAndImplement();
    const [run] = await f.implementRuns(item.id);
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: "toolchain_missing", infra: true });
    expect(f.fixSteps).toHaveLength(0);
  });

  it("checks_failed counts as a task failure toward max_attempts; the PR-check reason checks_failed is not used", async () => {
    const f = await setup({
      max_attempts: 2,
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "broken\n", "add a fault"),
      fix: () => undefined,
    });
    const item = await f.approveAndImplement();
    f.clock.advance(f.cfg.retry_max_ms);
    await f.step();
    const runs = await f.implementRuns(item.id);
    expect(runs.map((r) => r.outcome?.status === "failed" ? r.outcome.error_code : r.status)).toEqual(["checks_failed", "checks_failed"]);
    const now = (await f.store.getWorkItem(item.id))!;
    expect(now).toMatchObject({ blocked_on: "human", blocked_reason: "max_attempts" });
    const changes = await f.store.listStateChanges(item.id);
    expect(changes.find((c) => c.reason === "max_attempts")?.detail).toMatchObject({ error_code: "checks_failed", failure: "task", task_failures: 2 });
    expect(changes.map((c) => c.reason)).not.toContain("checks_failed");
    expect(f.source.comments.at(-1)!.body).toContain("a check before push (repo.check_commands) failed");
  });

  it("the fix step's prompt holds the output tail only after the egress scan; a finding drops it", async () => {
    const token = `ghp_${"A".repeat(36)}`;
    const f = await setup({
      checks: [["sh", "-c", "if [ -f src/leak.txt ]; then cat src/leak.txt; exit 1; fi", "leaky"]],
      implement: (wd) => commitFile(wd, "src/leak.txt", `config: ${token}\n`, "add a fault"),
      fix: fixBy("src/leak.txt"),
      scanner: new PatternEgressScanner(async () => []),
    });
    const item = await f.approveAndImplement();
    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    const prompt = f.fixSteps[0]!.prompt;
    expect(prompt).toContain("`sh -c");
    expect(prompt).toContain("leaky` failed (exited 1)");
    expect(prompt).not.toContain(token);
    expect(prompt).toContain("Its output is withheld");
  });

  it("after a fix commit the scope gate runs again: a fix outside allowed_paths fails with scope_violation, pushes no PR branch and keeps its commits for an agent retry", async () => {
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/type-error.txt", "x\n", "add a fault"),
      fix: (wd) => {
        removeFile(wd, "src/type-error.txt", "fix the type");
        commitFile(wd, "README.md", "changed\n", "also README");
      },
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    // Design 05-restart-asks: the commits go to the run's wip branch, marked `continue`; the PR branch is untouched.
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "scope_violation", wip: { branch: `factory/wip/${item.id}/${run.id}`, continue: true } });
    expect(f.broker.pushes()).toEqual([`factory/wip/${item.id}/${run.id}`]);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
  });
});

// Checks run with no database (design §4, decision changed 2026-11-13): the tool env and the slot env only.
describe("check commands get the tool env and the slot env only", { timeout: 60_000 }, () => {
  it("no database env reaches a check command or an agent run, and the PR body has no skip line", async () => {
    const f = await setup({
      implement: (wd) => commitFile(wd, "src/sqlite-fail.txt", "x\n", "add a fault"),
      fix: fixBy("src/sqlite-fail.txt"),
    });
    const item = await f.approveAndImplement();
    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    expect(f.checkExecs().length).toBeGreaterThan(CHECKS.length);
    const allowed = new Set(["PATH", "HOME", "GIT_CONFIG_GLOBAL", "SF_WORKER_INDEX", "SF_TEST_WORKERS", "SF_RATCHET_SHRINK"]);
    const database = /MYSQL|DATABASE|_DB_|DB_URL/;
    for (const e of f.checkExecs()) {
      for (const k of Object.keys(e.env)) expect(allowed.has(k), `${e.cmd}: ${k}`).toBe(true);
      expect(Object.keys(e.env).some((k) => database.test(k)), e.cmd).toBe(false);
    }
    expect(f.runner.specs.length).toBeGreaterThan(2);
    for (const s of f.runner.specs) expect(Object.keys(s.env_allowlist).some((k) => database.test(k))).toBe(false);
    const body = f.broker.prBody();
    expect(body).toContain("Checked before push:");
    expect(body).not.toMatch(/skipped/i);
  });
});
