import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { Run, WorkItem, WorkItemId, WorkerId } from "../src/shared/types.js";
import { Worker } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import type { AgentRunResult, AgentRunSpec } from "../src/shared/agent-runner.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/shared/sandbox.js";
import { STORE_BRANCH, type ToolBroker, type ToolCallContext, type ToolDescriptor, type ToolResult } from "../src/shared/tool-broker.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FAKE_GITHUB_TOOLS } from "./helpers/fakes/broker.js";
import { FakeAuth, FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, gates, issueRef, runComments, silent } from "./helpers/fakes/config.js";
import { git, gitTemplate } from "./helpers/git-fixture.js";
import { conflictAsk } from "../src/worker/runs/implement/conflict-ask.js";
import { testPathsOnly } from "../src/core/auto-grant.js";
import { failingTestFiles } from "../src/shared/checks.js";
import { NEEDS_HUMAN_MAX_CHARS, NEEDS_HUMAN_MAX_PATHS } from "../src/shared/outputs.js";
import { isCovered } from "../src/shared/policy.js";
import { newStore } from "./helpers/store.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// Sync before push (design §4, decided 2026-11-01): an implement run merges the freshly fetched
// origin/<base> into its branch before the pre-push checks, and resolves a conflict in the same run.

function write(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function commitFile(repo: string, path: string, content: string, msg: string): string {
  write(repo, path, content);
  git(repo, "add", "--", path);
  git(repo, "commit", "--quiet", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
}

/** Records every exec, so tests can see the order of git commands and the test command. */
class RecordingSandbox extends NoOpSandbox {
  execs: string[] = [];
  override exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
    this.execs.push(cmd.join(" "));
    return super.exec(h, cmd, o);
  }
}

/** Like the real broker's push_branch (never a force push), but to the local bare remote. */
class GitPushBroker implements ToolBroker {
  /** Every call that acts on the forge, in order. The read-only preflight is in `preflights` (as in FakeBroker). */
  calls: { ctx: ToolCallContext; name: string; args: Record<string, unknown> }[] = [];
  preflights: string[] = [];
  listTools(): ToolDescriptor[] {
    return [];
  }
  /** The GitHub broker's tools: the worker opens a PR and comments only through a broker that lists them. */
  allTools(): ToolDescriptor[] {
    return [...FAKE_GITHUB_TOOLS];
  }
  async call(ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const a = args as Record<string, unknown>;
    if (name === "forge.preflight") {
      this.preflights.push(name);
      return { ok: true, content: {} };
    }
    // The run's last step: the bare origin stands in for the forge, so the stored branch lands there at once;
    // outbound's push and PR (RFC 0015 M7) are logged into \`calls\` by the controller's FakeForge.
    if (name === STORE_BRANCH) {
      git(String(a.workdir), "push", "--quiet", "origin", `HEAD:refs/heads/${String(a.branch)}`);
      return { ok: true, content: { sha: git(String(a.workdir), "rev-parse", "HEAD").trim(), forge: true } };
    }
    this.calls.push({ ctx, name, args: a });
    return { ok: true, content: {} };
  }
  names() {
    return this.calls.map((c) => c.name);
  }
  /** The branches outbound pushed to the forge, in order. */
  pushed(): string[] {
    return this.calls.filter((c) => c.name === "forge.push_branch").map((c) => String(c.args.branch));
  }
}

/** The wip branch a failed run kept its commits on (design §5 Restarts). */
const wipOf = (run: Run) => (run.outcome?.status === "failed" ? run.outcome.wip : undefined);

/** The implement run's gate comments, handed to outbound as thread entries (RFC 0015 M7). */
async function gateComments(f: { store: Parameters<typeof runComments>[0] }, id: WorkItemId) {
  return (await runComments(f.store, id)).filter((c) => /factory:(merge-conflict|checks|scope):/.test(c.marker));
}

const spec = {
  in_short: "AS-IS: nothing checks the scope.\nTO-BE: CI checks the scope.",
  problem: "Change a",
  done_criteria: ["a changes"],
  done_checks: [{ line: "a changes", test_file: "tests/a.test.ts" }],
  desired_output: "a",
  scope: "src only",
  allowed_paths: ["src/"],
  files_to_change: ["src/a.txt"],
  tier: 2,
  tier_reason: "small",
  estimated_lines: 10,
  estimated_files: 1,
};

type AgentStep = (workdir: string, spec: AgentRunSpec) => void;

/** A bare origin with main (README, src/a.txt, docs/x.txt), a dev clone and a factory checkout. */
const buildRepos = (root: string) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "README.md", "hi\n", "init");
  commitFile(dev, "src/a.txt", "a\n", "add a");
  commitFile(dev, "docs/x.txt", "x\n", "add x");
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
};
const repos = gitTemplate(buildRepos);

/**
 * A copy of the template's repositories. The implementer edits src/a.txt and commits; `moveMain` runs while it
 * works, standing in for a merge to main mid-run. The conflict step runs only when the worker asks for a
 * conflict resolution.
 */
async function setup(opts: {
  moveMain?: (dev: string) => void;
  resolve?: AgentStep;
  /** The retry of a failed conflict step, as a resolve step (role `resolve`). Absent: it changes nothing. */
  retry?: AgentStep;
  /** Extra commits the implementer makes after editing src/a.txt. */
  implementExtra?: (workdir: string) => void;
  testCommand?: string[];
  review?: () => "pass" | "bug";
  /** Move main during every implement run, not only the first. */
  moveEveryRun?: boolean;
} = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const root = repos.copy();
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  const repo = join(root, "repo");

  const cfg: FactoryConfig = {
    ...config,
    repo: { ...config.repo, path: repo, test_command: opts.testCommand ?? ["sh", "-c", "! grep -rq '<<<<<<<' src"] },
  };
  let implementCount = 0;
  const conflictSteps: AgentRunSpec[] = [];
  const resolveSteps: AgentRunSpec[] = [];
  const reply = (): Partial<AgentRunResult> => ({ output: { summary: "changed a", next_steps: "none" } });
  const runner = new FakeRunner({
    triage: () => ({ output: spec }),
    implement: (s) => {
      if (s.prompt.includes("## Merge conflicts")) {
        conflictSteps.push(s);
        opts.resolve?.(s.sandbox.workdir, s);
        return reply();
      }
      implementCount++;
      commitFile(s.sandbox.workdir, "src/a.txt", `a from the implementer, run ${implementCount}\n`, `implementer edits a (${implementCount})`);
      opts.implementExtra?.(s.sandbox.workdir);
      if (implementCount === 1 || opts.review || opts.moveEveryRun) opts.moveMain?.(dev);
      return reply();
    },
    review: () => ({ output: { verdict: opts.review?.() ?? "pass", tier: 2, findings: ["fix it"], summary: "s" } }),
    resolve: (s) => {
      resolveSteps.push(s);
      opts.retry?.(s.sandbox.workdir, s);
      return reply();
    },
  });
  const source = new FakeSource();
  const sandbox = new RecordingSandbox(join(repo, ".worktrees"));
  const broker = new GitPushBroker();
  const storage = new MemoryStorage();
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  const controller = new ControllerRole({ store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage, clock, config: cfg,
    prompts: { triage: "T", implement: "I", review: "R", resolve: "S" }, log: silent, scanner: cleanScanner, toolEnv, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(5);
  /** Takes the issue in and approves the spec, so one implement run executes. */
  const approveAndImplement = async (): Promise<WorkItem> => {
    source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
    await step();
    source.queue.push({ kind: "spec_approved", source: src, comment_id: "500", approver: alice });
    await step();
    return (await store.getWorkItemBySource("github_issue", src.id))!;
  };
  const remote = (ref: string) => git(origin, "rev-parse", ref);
  const remoteHas = (ref: string) => {
    try {
      remote(ref);
      return true;
    } catch {
      return false;
    }
  };
  /** Whether `sha` is in the history of origin's `ref`. */
  const contains = (ref: string, sha: string) => {
    try {
      git(origin, "merge-base", "--is-ancestor", sha, ref);
      return true;
    } catch {
      return false;
    }
  };
  const implementRuns = async (id: string) => (await store.listRuns(id as WorkItem["id"])).filter((r) => r.kind === "implement");
  return {
    store, storage, source, sandbox, broker, runner, controller, worker, clock, step, approveAndImplement, dev, origin, root,
    remote, remoteHas, contains, implementRuns, conflictSteps, resolveSteps, cfg, implementCount: () => implementCount,
  };
}

let mainEdits = 0;
const MAIN_EDITS_A = (dev: string) => {
  git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
  commitFile(dev, "src/a.txt", `a from main ${++mainEdits}\n`, "main edits a");
  git(dev, "push", "--quiet", "origin", "main");
};

const resolveA: AgentStep = (wd) => {
  write(wd, "src/a.txt", "a merged\n");
  git(wd, "add", "--", "src/a.txt");
};

// The conflict rules prompts/implement.md no longer carries (wi_314a66e5): the first conflict step runs under
// the implement role, so its own "## Merge conflicts" prompt gives each of them. One run, shared by the tests.
describe("implement run: the conflict step's prompt gives every conflict rule", { timeout: 60_000 }, () => {
  let conflictPrompt: Promise<string> | undefined;
  const promptOnce = () => (conflictPrompt ??= (async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA });
    await f.approveAndImplement();
    return f.conflictSteps[0]!.prompt;
  })());

  it.each([
    ["keep both sides", "so both the base's changes and this work item's changes are kept"],
    ["read the listed base commits with git show", "read the base commits listed below (`git show <sha>`) to see what the base intended"],
    ["remove conflict markers and git add each file", "Remove every conflict marker, then `git add` each resolved file."],
    ["do not commit, abort, rebase, reset or force", "Do not commit, abort the merge, rebase, reset or force anything"],
    ["stay inside the allowed paths", "The allowed paths still apply; a change outside them blocks the push."],
    ["name migrations by the repository's rule", "Migrations: name and place each migration by the repository's own migration naming rule."],
    ["rename ours on a migration clash", "When both sides add a migration that clashes under that rule, keep the base's migration as it is and rename ours to the next free name the rule allows."],
  ])("%s", async (_rule, text) => {
    expect(await promptOnce()).toContain(text);
  });
});

// Real git clone/merge work per test: 2–5s each alone, more under a full parallel run.
describe("implement run: sync with base before push", { timeout: 60_000 }, () => {
  it("main moved with no conflict: the pushed branch contains the new base commit and merges cleanly", async () => {
    let mainSha = "";
    const f = await setup({
      moveMain: (dev) => {
        git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
        mainSha = commitFile(dev, "docs/x.txt", "x from main\n", "main edits x");
        git(dev, "push", "--quiet", "origin", "main");
      },
    });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;

    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    expect(f.contains(branch, mainSha)).toBe(true);
    // Mergeable: main is already in the branch, so merging the PR into main is a fast-forward.
    expect(f.contains(branch, f.remote("refs/heads/main"))).toBe(true);
    const merge = git(f.origin, "log", "-1", "--format=%P %s", branch);
    expect(merge.split(" ")).toContain(mainSha); // a merge commit, not a rebase
    expect(merge).toContain(`Merge origin/main`);
    // docs/x.txt changed only on main: the scope gate does not count it (src/ is the only allowed path).
    expect(f.broker.names()).toEqual(["forge.push_branch", "forge.open_change"]);
    expect(f.conflictSteps).toHaveLength(0);
    // The base commit the merge and the gates used is the one fetched after the implementer exited.
    expect(f.sandbox.execs).toContain(`git diff --name-only -z --no-renames ${mainSha}...HEAD`);
    expect(f.sandbox.execs).toContain(`git diff --numstat -z -M ${mainSha}...HEAD`);
    const handoffs = await f.store.listHandoffs(item.id);
    expect(handoffs.map((h) => h.worked_on)).toEqual(["implementer edits a (1)", expect.stringContaining("Merge origin/main")]);
  });

  it("main did not move: no merge commit, the branch is pushed as the implementer left it", async () => {
    const f = await setup();
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;
    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    expect(git(f.origin, "log", "-1", "--format=%s", branch)).toBe("implementer edits a (1)");
    expect(f.sandbox.execs.some((c) => c.includes(" merge --no-ff"))).toBe(false);
  });

  it("a conflict is resolved by the agent in the same run; the merge commit is pushed and the pre-push checks run after it", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;
    const mainSha = f.remote("refs/heads/main");

    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    expect(f.conflictSteps).toHaveLength(1);
    const prompt = f.conflictSteps[0]!.prompt;
    expect(prompt).toContain("- `src/a.txt`");
    expect(prompt).toContain(`${mainSha.slice(0, 8)} main edits a`);
    expect(prompt).not.toContain("add x"); // only base commits since the fork that touched the conflicting files
    // Only the run's own git folder (#94): never the factory repo's .git.
    const writable = f.conflictSteps[0]!.writable_paths;
    expect(writable).toHaveLength(1);
    expect(writable[0]).toMatch(/[/]\.worktrees[/]sbx_[^/]+[/]\.git$/);

    const head = git(f.origin, "log", "-1", "--format=%P%n%s", branch).split("\n");
    expect(head[0]!.split(" ")).toContain(mainSha);
    expect(head[1]).toContain("Merge origin/main");
    expect(git(f.origin, "show", `${branch}:src/a.txt`)).toBe("a merged");

    // Order: merge → agent → test command → merge commit → scope gate → size gate → push.
    const ex = f.sandbox.execs;
    const at = (p: string) => ex.findIndex((c) => c.startsWith(p));
    expect(at("git -c core.hooksPath=/dev/null merge --no-ff")).toBeGreaterThan(at("git fetch"));
    expect(at("sh -c")).toBeGreaterThan(at("git -c core.hooksPath=/dev/null merge --no-ff"));
    expect(at("git -c core.hooksPath=/dev/null commit --no-edit")).toBeGreaterThan(at("sh -c"));
    expect(at(`git diff --name-only -z --no-renames ${mainSha}...HEAD`)).toBeGreaterThan(at("git -c core.hooksPath=/dev/null commit"));
    expect(at(`git diff --numstat -z -M ${mainSha}...HEAD`)).toBeGreaterThan(at("git diff --name-only -z --no-renames"));
    expect(f.broker.names()).toEqual(["forge.push_branch", "forge.open_change"]);
    expect(await f.store.listHandoffs(item.id)).toHaveLength(2);
    // The sync conflict is recorded per file, and the PR's file list is stored (design §5, 2026-11-03).
    expect(await f.store.conflictCounts(item.project)).toEqual(new Map([["src/a.txt", 1]]));
    expect(item.pr_files).toEqual(["src/a.txt"]);
    // Two agent steps, two transcripts: the conflict step does not overwrite the first.
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "succeeded" });
    expect((await f.storage.list(`transcripts/${item.id}/${run.id}`)).sort()).toEqual([
      `transcripts/${item.id}/${run.id}.json`,
      `transcripts/${item.id}/${run.id}.merge.json`,
    ]);
  });

  it("conflicts left after the agent's step fail the run with merge_conflict: the commits go to the wip branch only, no handoffs, a comment on the issue", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: () => undefined });
    const item = await f.approveAndImplement();

    const runs = await f.implementRuns(item.id);
    expect(runs[0]!.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false, conflicts: ["src/a.txt"] });
    expect(runs.map((r) => r.status)).toEqual(["failed", "queued"]); // a task failure: retried after backoff
    expect(await f.store.getWorkItem(item.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", restart_count: 0 });
    // The implementer's last commit, not the conflicted merge, is kept on the wip branch; the PR branch gets nothing.
    const wip = wipOf(runs[0]!)!;
    expect(wip).toMatchObject({ branch: `factory/wip/${item.id}/${runs[0]!.id}`, commits: 1 });
    expect(f.broker.pushed()).toEqual([wip.branch]);
    expect(f.broker.names()).not.toContain("forge.open_change");
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    expect(f.remote(`refs/heads/${wip.branch}`)).toBe(wip.head);
    expect(git(f.origin, "log", "-1", "--format=%s", wip.head)).toBe("implementer edits a (1)");
    expect(runs[1]!.input?.wip).toEqual(wip);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);

    const [c] = (await gateComments(f, item.id));
    expect(c!.number).toBe(5);
    expect(c!.marker).toBe(`<!-- factory:merge-conflict:${runs[0]!.id} -->`);
    expect(c!.body).toContain("- `src/a.txt`");
    expect(c!.body).toContain(`wip branch \`${wip.branch}\``);
    expect(c!.body).not.toContain("Nothing was pushed.");
  });

  it("tests failing after the resolution fail the run with merge_conflict and push nothing", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, testCommand: ["sh", "-c", "exit 3"] });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false });
    if (run.outcome?.status === "failed") {
      expect(run.outcome.detail).toContain("tests failed");
      expect(run.outcome.detail).toContain("retry as a resolve step failed too");
    }
    expect(f.conflictSteps).toHaveLength(1);
    expect(f.resolveSteps).toHaveLength(1);
    expect(f.broker.pushed()).toEqual([wipOf(run)!.branch]);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
    expect((await gateComments(f, item.id))[0]!.body).toContain(`wip branch \`${wipOf(run)!.branch}\``);
  });

  // A resolution whose checks fail only on test files it may not edit asks for them (design 05-merge-conflict, 2026-11-18).
  /** A test command that fails, naming `files` as vitest does, while src/a.txt holds a merge resolution. */
  const failsOn = (...files: string[]) => ["sh", "-c", `if grep -q merged src/a.txt; then ${files.map((f) => `echo ' FAIL  ${f} > keeps a'; `).join("")}echo 'AssertionError: expected a'; exit 1; fi`];
  const retryA: AgentStep = (wd) => write(wd, "src/a.txt", "a merged by the retry\n");

  it("a resolution failing only on a test file outside allowed_paths ends in a needs_human ask for it, pushes nothing, and is granted once", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, retry: retryA, testCommand: failsOn("tests/b.test.ts") });
    const item = await f.approveAndImplement();
    const [first] = await f.implementRuns(item.id);
    expect(first!.outcome).toMatchObject({ status: "succeeded", data: { needs_human: { paths: ["tests/b.test.ts"] } } });
    if (first!.outcome?.status === "succeeded") expect(String((first!.outcome.data.needs_human as { reason: string }).reason)).toContain("tests/b.test.ts");
    expect(f.resolveSteps).toHaveLength(1); // the retry ran first
    expect((await gateComments(f, item.id)).filter((c) => c.marker.includes("merge-conflict"))).toEqual([]);
    // The controller's once-only test-path grant (auto_grant_test_paths, on by default) runs the item again; that run
    // starts from the base, so the first run's resolution was never pushed.
    expect((await f.store.getWorkItem(item.id))!.allowed_paths).toEqual([...spec.allowed_paths, "tests/b.test.ts"]);
    expect((await f.implementRuns(item.id)).map((r) => r.id)).toContain(first!.id);
    expect(f.implementCount()).toBe(2);
    expect(git(f.origin, "show", `refs/heads/factory/${item.id}:src/a.txt`)).toBe("a from the implementer, run 2");
  });

  it("the retry prompt names each failing test and quotes the check output tail in a fence", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, retry: retryA, testCommand: failsOn("tests/b.test.ts", "tests/c.test.ts") });
    await f.approveAndImplement();
    const prompt = f.resolveSteps[0]!.prompt;
    const section = prompt.slice(prompt.indexOf("## Earlier attempt in this run"));
    expect(section).toContain("tests failed after the resolution (`sh -c");
    expect(section).toContain("- `tests/b.test.ts > keeps a`");
    expect(section).toContain("- `tests/c.test.ts > keeps a`");
    expect(section.indexOf("tests/b.test.ts > keeps a")).toBeLessThan(section.indexOf("tests/c.test.ts > keeps a"));
    expect(section).toMatch(/```text\n[^`]*AssertionError: expected a\n+```$/);
  });

  it("a failed resolution stores its failing tests and check tail, and the comment lists them with the tail fenced", async () => {
    const cmd = ["sh", "-c", "if grep -q merged src/a.txt; then echo ' FAIL  src/b.test.ts > keeps a'; echo 'ARCHITECTURE.md is stale: run npm run gen:architecture'; exit 1; fi"];
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, retry: retryA, testCommand: cmd });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", failing_tests: ["src/b.test.ts > keeps a"] });
    const o = run.outcome as unknown as { detail: string; check_output_tail: string };
    expect(o.detail).toContain("failing tests: src/b.test.ts > keeps a; a generated file is stale or missing: regenerate it with `npm run gen:architecture`");
    expect(o.check_output_tail).toContain("run npm run gen:architecture");
    const body = (await gateComments(f, item.id)).find((c) => c.marker.includes("merge-conflict"))!.body;
    expect(body).toContain("Failing tests:\n- `src/b.test.ts > keeps a`");
    expect(body).toMatch(/The check's output, last lines:\n\n```text\n[\s\S]*run npm run gen:architecture\n+```/);
  });

  it("a resolution failing on a test file covered by allowed_paths, or on a gate-list file, still fails with merge_conflict", async () => {
    for (const file of ["src/b.test.ts", "tests/architecture/settings-monotonic.test.ts"]) {
      const cmd = ["sh", "-c", `if grep -q merged src/a.txt; then echo ' FAIL  ${file} > keeps a'; exit 1; fi`];
      const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, retry: retryA, testCommand: cmd });
      const item = await f.approveAndImplement();
      const run = (await f.implementRuns(item.id))[0]!;
      expect(run.outcome, file).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false });
      if (run.outcome?.status === "failed") {
        const sentence = "tests failed after the resolution (`" + cmd.join(" ") + "` exited 1); failing tests: " + file + " > keeps a";
        // The detail is cut at 500 characters (the check command here is long): the sentence names the tests first.
        expect(run.outcome.detail, file).toBe((sentence + "; the retry as a resolve step failed too: " + sentence + "; conflicting files: src/a.txt").slice(0, 500));
        expect(run.outcome).toMatchObject({ failing_tests: [file + " > keeps a"], check_output_tail: expect.stringContaining("FAIL  " + file) });
      }
      expect(f.broker.pushed()).toEqual([wipOf(run)!.branch]);
    }
  });

  it("asks only when every failing file is a test file by test_globs and outside allowed_paths", () => {
    const failed = (...files: string[]) => ({ command: ["npm", "test"], how: "exited 1", tail: files.map((f) => ` FAIL  ${f} > x`).join("\n") });
    /** The rules implement.run.ts passes in, with the switch on and `globs` as test_globs. */
    const rules = (allowed: string[], globs = ["tests/**"]) => ({
      failingTestFiles, covered: (p: string) => isCovered(p, allowed), grantable: (ps: readonly string[]) => testPathsOnly(ps, globs),
      maxPaths: NEEDS_HUMAN_MAX_PATHS, maxChars: NEEDS_HUMAN_MAX_CHARS,
    });
    expect(conflictAsk(failed("tests/b.test.ts"), rules(["src/"]))).toMatchObject({ paths: ["tests/b.test.ts"] });
    expect(conflictAsk(failed("tests/b.test.ts"), rules(["src/"]))!.reason).toContain("`npm test` exited 1");
    expect(conflictAsk(failed("lib/b.test.ts"), rules(["src/"]))).toBeNull(); // not a test file by test_globs
    expect(conflictAsk(failed("tests/b.test.ts", "lib/b.test.ts"), rules(["src/"]))).toBeNull();
    expect(conflictAsk(failed("tests/b.test.ts"), rules(["tests/b.test.ts"]))).toBeNull(); // covered
    expect(conflictAsk({ ...failed(), tail: "exit 3" }, rules(["src/"]))).toBeNull(); // no test file named
    expect(conflictAsk(undefined, rules(["src/"]))).toBeNull(); // not a check failure
    const many = Array.from({ length: NEEDS_HUMAN_MAX_PATHS + 1 }, (_, i) => `tests/t${i}.test.ts`);
    expect(conflictAsk(failed(...many), rules(["src/"]))).toBeNull(); // more than one ask carries
    expect(conflictAsk(failed("tests/b.test.ts"), { ...rules(["src/"]), grantable: () => false })).toBeNull(); // auto_grant_test_paths off
  });

  it("a resolution failing on an out-of-scope test file and on a covered one still fails with merge_conflict", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: resolveA, retry: retryA, testCommand: failsOn("tests/b.test.ts", "src/b.test.ts") });
    const item = await f.approveAndImplement();
    expect((await f.implementRuns(item.id))[0]!.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict" });
  });

  it("a resolution left unstaged (markers staged, clean file in the working tree) fails with merge_conflict and pushes nothing", async () => {
    const f = await setup({
      moveMain: MAIN_EDITS_A,
      resolve: (wd) => {
        git(wd, "add", "--", "src/a.txt"); // stages the file with its conflict markers
        write(wd, "src/a.txt", "a merged\n"); // fixed in the working tree only
      },
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false });
    if (run.outcome?.status === "failed") expect(run.outcome.detail).toContain("not staged");
    expect(f.sandbox.execs.some((c) => c.startsWith("sh -c"))).toBe(false); // tests never ran on an unstaged tree
    expect(f.broker.pushed()).toEqual([wipOf(run)!.branch]);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
    expect((await gateComments(f, item.id))[0]!.body).toContain(`wip branch \`${wipOf(run)!.branch}\``);
  });

  it("an agent that commits the markers itself and fixes only the working tree fails with merge_conflict", async () => {
    const f = await setup({
      moveMain: MAIN_EDITS_A,
      resolve: (wd) => {
        git(wd, "add", "--", "src/a.txt");
        git(wd, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "--quiet", "--no-edit");
        write(wd, "src/a.txt", "a merged\n");
      },
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false });
    expect(f.broker.pushed()).toEqual([wipOf(run)!.branch]);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    // The agent's commit of the markers is not kept: the wip branch is the implementer's last commit.
    expect(git(f.origin, "log", "-1", "--format=%s", wipOf(run)!.head)).toBe("implementer edits a (1)");
  });

  it("merge_conflict counts toward max_attempts and the last-attempt comment names the code with its label", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: () => undefined, moveEveryRun: true });
    const item = await f.approveAndImplement();
    for (let i = 1; i < gates(f.cfg).max_attempts; i++) {
      f.clock.advance(f.cfg.retry_max_ms);
      await f.step();
    }
    const runs = await f.implementRuns(item.id);
    expect(runs.map((r) => r.outcome?.status === "failed" && r.outcome.error_code)).toEqual(
      Array(gates(f.cfg).max_attempts).fill("merge_conflict"),
    );
    expect(await f.store.getWorkItem(item.id)).toMatchObject({ blocked_on: "human", blocked_reason: "max_attempts" });
    const last = f.source.comments.at(-1)!.body;
    expect(last).toContain("`merge_conflict`: the branch conflicts with the base branch and the conflict could not be resolved");
  }, 60_000); // max_attempts full implement runs, each with real git clone/merge work

  it("a resolution that touches a non-conflicting file outside allowed_paths is stopped by the scope gate", async () => {
    const f = await setup({
      moveMain: MAIN_EDITS_A,
      resolve: (wd, s) => {
        resolveA(wd, s);
        write(wd, "outside.txt", "sneaked in\n");
        git(wd, "add", "--", "outside.txt");
      },
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "scope_violation", infra: false });
    if (run.outcome?.status === "failed") {
      expect(run.outcome.detail).toContain("outside.txt");
      expect(run.outcome.detail).not.toContain("src/a.txt");
    }
    // Only the run's wip branch is pushed (design 05-restart-asks), never the PR branch.
    expect(f.broker.pushed()).toEqual([`factory/wip/${item.id}/${run.id}`]);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
    expect((await gateComments(f, item.id))[0]!.marker).toBe(`<!-- factory:scope:${run.id} -->`);
  });

  it("a review-fix push on an open PR syncs with base first", async () => {
    let reviews = 0;
    const mains: string[] = [];
    const f = await setup({
      review: () => (reviews++ === 0 ? "bug" : "pass"),
      moveMain: (dev) => {
        git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
        mains.push(commitFile(dev, `docs/m${mains.length}.txt`, "m\n", `main moves ${mains.length}`));
        git(dev, "push", "--quiet", "origin", "main");
      },
    });
    const item = await f.approveAndImplement();
    expect(item).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending", change_ref: "42" });
    expect(mains).toHaveLength(2); // main moved during the first implement and during the review fix
    const branch = `refs/heads/factory/${item.id}`;
    expect(f.contains(branch, mains[1]!)).toBe(true);
    expect(git(f.origin, "log", "-1", "--format=%s", branch)).toContain("Merge origin/main");
    expect(f.broker.names().filter((n) => n === "forge.push_branch")).toHaveLength(2);
  });
  it("a failed conflict step is retried as a resolve step in the same run; the merge is pushed, no new implement run", async () => {
    const f = await setup({
      moveMain: MAIN_EDITS_A,
      resolve: () => undefined, // the first step leaves the conflict
      retry: (wd) => write(wd, "src/a.txt", "a merged by the retry\n"), // resolves without staging
    });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;

    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    const runs = await f.implementRuns(item.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.outcome).toMatchObject({ status: "succeeded", data: { conflicts: ["src/a.txt"] } });
    expect(f.implementCount()).toBe(1); // the work was not rebuilt
    expect(f.conflictSteps).toHaveLength(1);
    expect(f.resolveSteps).toHaveLength(1);
    const retry = f.resolveSteps[0]!;
    expect(retry.system_prompt).toBe("S");
    expect(retry.prompt).toContain("# Resolve merge conflicts");
    expect(retry.prompt).toContain("### `src/a.txt`");
    expect(retry.prompt).toContain("## Earlier attempt in this run");
    expect(retry.prompt).toContain("unmerged paths remain");
    expect(retry.writable_paths).toEqual(f.conflictSteps[0]!.writable_paths);

    expect(git(f.origin, "show", `${branch}:src/a.txt`)).toBe("a merged by the retry");
    expect(git(f.origin, "log", "-1", "--format=%s", branch)).toContain("Merge origin/main");
    expect(f.contains(branch, f.remote("refs/heads/main"))).toBe(true);
    expect(f.broker.names()).toEqual(["forge.push_branch", "forge.open_change"]);
    expect((await f.storage.list(`transcripts/${item.id}/${runs[0]!.id}`)).sort()).toEqual([
      `transcripts/${item.id}/${runs[0]!.id}.json`,
      `transcripts/${item.id}/${runs[0]!.id}.merge.json`,
      `transcripts/${item.id}/${runs[0]!.id}.resolve.json`,
    ]);
  });

  it("a modify/delete conflict the retry resolves by deleting the file: the deletion is staged and the merge is pushed", async () => {
    const f = await setup({
      moveMain: (dev) => {
        git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
        git(dev, "rm", "--quiet", "--", "src/a.txt");
        commitFile(dev, "src/b.txt", "a moved to b\n", "main replaces a with b");
        git(dev, "push", "--quiet", "origin", "main");
      },
      resolve: () => undefined, // the first step leaves the conflict
      retry: (wd) => rmSync(join(wd, "src/a.txt")), // takes the base's deletion, without staging it
    });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;
    const runs = await f.implementRuns(item.id);
    expect(runs[0]!.outcome).toMatchObject({ status: "succeeded", data: { conflicts: ["src/a.txt"] } });
    expect(git(f.origin, "ls-tree", "--name-only", "-r", branch, "--", "src")).toBe("src/b.txt");
    expect(f.contains(branch, f.remote("refs/heads/main"))).toBe(true);
  });

  it("the resolve-step retry keeps the gates: markers left fail merge_conflict and push nothing", async () => {
    const f = await setup({ moveMain: MAIN_EDITS_A, resolve: () => undefined, retry: () => undefined });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict", infra: false });
    if (run.outcome?.status === "failed") expect(run.outcome.detail).toContain("conflict markers left in: src/a.txt");
    expect(f.sandbox.execs.some((c) => c.startsWith("sh -c"))).toBe(false);
    expect(f.broker.pushed()).toEqual([wipOf(run)!.branch]);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
    expect(await f.store.listHandoffs(item.id)).toEqual([]);
  });

  it("the retry after merge_conflict resolves on the kept commits with one resolve step and pushes the merge", async () => {
    let resolves = 0;
    const f = await setup({
      moveMain: MAIN_EDITS_A,
      resolve: () => undefined,
      // The failed run's resolve step leaves the conflict; the retry's resolves it.
      retry: (wd) => (resolves++ === 0 ? undefined : write(wd, "src/a.txt", "a merged on the retry\n")),
    });
    const item = await f.approveAndImplement();
    const [failed] = await f.implementRuns(item.id);
    const wip = wipOf(failed!)!;
    f.clock.advance(f.cfg.retry_max_ms);
    await f.step();
    const branch = `refs/heads/factory/${item.id}`;
    expect((await f.implementRuns(item.id))[1]!.outcome).toMatchObject({ status: "succeeded", data: { conflicts: ["src/a.txt"] } });
    expect(f.implementCount()).toBe(1); // the work was not rebuilt
    expect(f.conflictSteps).toHaveLength(1); // the failed run's only
    expect(f.resolveSteps).toHaveLength(2);
    expect(f.resolveSteps[1]!.prompt).toContain("### `src/a.txt`");
    expect(f.resolveSteps[1]!.prompt).not.toContain("## Earlier attempt in this run");
    expect(f.contains(branch, wip.head)).toBe(true);
    expect(f.contains(branch, f.remote("refs/heads/main"))).toBe(true);
    expect(git(f.origin, "show", `${branch}:src/a.txt`)).toBe("a merged on the retry");
    expect(f.broker.pushed()).toEqual([wip.branch, `factory/${item.id}`]);
  });

  it("a failed conflict step and a failed retry on an open PR push nothing: the PR branch is unchanged", async () => {
    let moves = 0;
    let reviews = 0;
    const f = await setup({
      review: () => (reviews++ === 0 ? "bug" : "pass"),
      // The first implement run sees an unrelated base change; the review fix sees one that conflicts.
      moveMain: (dev) => (moves++ === 0 ? (git(dev, "pull", "--quiet", "--ff-only", "origin", "main"),
        commitFile(dev, "docs/m.txt", "m\n", "main moves"), git(dev, "push", "--quiet", "origin", "main")) : MAIN_EDITS_A(dev)),
      resolve: () => undefined,
      retry: () => undefined,
    });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;
    const runs = await f.implementRuns(item.id);
    expect(runs.map((r) => r.status)).toEqual(["succeeded", "failed", "queued"]);
    expect(runs[1]!.outcome).toMatchObject({ status: "failed", error_code: "merge_conflict" });
    expect(f.resolveSteps).toHaveLength(1);
    // One push to the PR branch only: the first run's. The PR branch is what that push left; the failed run's commits are on its wip branch.
    expect(f.broker.pushed()).toEqual([`factory/${item.id}`, wipOf(runs[1]!)!.branch]);
    expect(git(f.origin, "show", `${branch}:src/a.txt`)).toBe("a from the implementer, run 1");
    expect(git(f.origin, "log", "-1", "--format=%s", branch)).toContain("Merge origin/main");
    expect(f.contains(branch, f.remote("refs/heads/main"))).toBe(false);
  });

  it("a conflict in a file outside allowed_paths that both sides changed: merges, passes the gates and pushes", async () => {
    const f = await setup({
      implementExtra: (wd) => commitFile(wd, "docs/x.txt", "x from the implementer\n", "implementer edits x"),
      moveMain: (dev) => {
        git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
        commitFile(dev, "docs/x.txt", "x from main\n", "main edits x");
        git(dev, "push", "--quiet", "origin", "main");
      },
      resolve: (wd) => {
        write(wd, "docs/x.txt", "x merged\n");
        git(wd, "add", "--", "docs/x.txt");
      },
    });
    const item = await f.approveAndImplement();
    const branch = `refs/heads/factory/${item.id}`;
    expect(item).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "succeeded", data: { conflicts: ["docs/x.txt"] } });
    expect(git(f.origin, "show", `${branch}:docs/x.txt`)).toBe("x merged");
    expect(f.broker.names()).toEqual(["forge.push_branch", "forge.open_change"]);
    expect((await gateComments(f, item.id)).some((c) => c.marker.startsWith("<!-- factory:scope:"))).toBe(false);
  });

  it("an unrelated file outside allowed_paths still fails scope_violation and pushes no PR branch, conflict or not", async () => {
    const f = await setup({
      implementExtra: (wd) => commitFile(wd, "README.md", "readme from the implementer\n", "implementer edits README"),
      moveMain: MAIN_EDITS_A,
      resolve: resolveA,
    });
    const item = await f.approveAndImplement();
    const run = (await f.implementRuns(item.id))[0]!;
    expect(run.outcome).toMatchObject({ status: "failed", error_code: "scope_violation", infra: false });
    if (run.outcome?.status === "failed") {
      expect(run.outcome.detail).toContain("README.md");
      expect(run.outcome.detail).not.toContain("src/a.txt");
    }
    expect(f.broker.pushed()).toEqual([`factory/wip/${item.id}/${run.id}`]);
    expect(f.remoteHas(`refs/heads/factory/${item.id}`)).toBe(false);
  });
});
