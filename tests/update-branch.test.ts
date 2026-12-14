import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/load-config.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { WorkItemId, WorkerId } from "../src/shared/types.js";
import { Worker } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { LocalToolBroker } from "../src/impl/broker/local-tool-broker.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/shared/sandbox.js";
import type { ForgeEvent } from "../src/shared/forge.js";
import { STORE_BRANCH, type ToolBroker, type ToolCallContext, type ToolDescriptor, type ToolResult } from "../src/shared/tool-broker.js";
import { FAKE_GITHUB_TOOLS } from "./helpers/fakes/broker.js";
import { FakeAuth, FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { GitForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, config, silent, cleanScanner, fakePrRef, runComments } from "./helpers/fakes/config.js";
import { git, gitTemplate } from "./helpers/git-fixture.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { PROJECT_KEY, issue, newStore, system } from "./helpers/store.js";

function commitFile(repo: string, path: string, content: string, msg: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", msg);
}

/** Records every exec, so tests can see the test command's argv and env. */
class RecordingSandbox extends NoOpSandbox {
  execs: { cmd: string[]; env: Readonly<Record<string, string>> }[] = [];
  override exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
    this.execs.push({ cmd: [...cmd], env: o.env });
    return super.exec(h, cmd, o);
  }
}

/**
 * Like the real GitHub broker's `git.store_branch` (RFC 0015 M7): the run folder's HEAD written to the factory repo's
 * staging ref, nothing on the forge. `pushError`: the store is refused.
 */
class GitStoreBroker implements ToolBroker {
  calls: { ctx: ToolCallContext; name: string; args: Record<string, unknown> }[] = [];
  pushError: { error_code: string; message: string } | null = null;

  listTools(): ToolDescriptor[] {
    return [];
  }
  /** The GitHub broker's tools: the worker opens a PR and comments only through a broker that lists them. */
  allTools(): ToolDescriptor[] {
    return [...FAKE_GITHUB_TOOLS];
  }
  async call(ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const a = args as Record<string, unknown>;
    this.calls.push({ ctx, name, args: a });
    if (name === STORE_BRANCH) {
      if (this.pushError) return { ok: false, ...this.pushError };
      const workdir = String(a.workdir);
      git(workdir, "push", "--quiet", "--force", this.repo, `HEAD:refs/factory/outbound/${String(a.branch)}`);
      return { ok: true, content: { sha: git(workdir, "rev-parse", "HEAD"), forge: true } };
    }
    return { ok: true, content: {} };
  }
  constructor(private readonly repo: string) {}
  stores() {
    return this.calls.filter((c) => c.name === STORE_BRANCH);
  }
}

type Scenario = "clean" | "conflict";

/** A bare origin with main (README, a.txt, src/c.txt) pushed from a dev clone. */
const repos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "README.md", "hi\n", "init");
  commitFile(dev, "a.txt", "a\n", "a");
  commitFile(dev, "src/c.txt", "c\n", "c");
  git(dev, "push", "--quiet", "origin", "main");
});

/**
 * A copy of the template, a factory/<id> branch with one commit, and main advanced after it: a change to another
 * file ("clean") or to the same files ("conflict"). The item waits for a human merge of PR 42.
 */
async function setup(scenario: Scenario, opts: { testCommand?: string[]; localItem?: boolean } = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  // `localItem`: a local item that opened PR 42 before #427 (the PR #429 case): its source is local, its PR is real.
  const filed = opts.localItem ? { ...issue(7), source: { type: "local" as const, id: "local-pr-era", link: "" } } : issue(7);
  const created = (await store.createWorkItem(filed, system)).item;
  const moved = await store.transition({
    id: created.id,
    expected_version: created.version,
    patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", change_ref: "42" },
    actor: system,
    reason: "test_setup",
  });
  if (!moved.ok) throw new Error("setup transition failed");
  const id = created.id;
  const branch = `factory/${id}`;

  const root = repos.copy();
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  const repo = join(root, "repo");
  git(dev, "checkout", "--quiet", "-b", branch);
  if (scenario === "clean") commitFile(dev, "feature.txt", "feature\n", "feature");
  else {
    writeFileSync(join(dev, "a.txt"), "branch a\n");
    commitFile(dev, "src/c.txt", "branch c\n", "branch edits a and c");
  }
  git(dev, "push", "--quiet", "origin", branch);
  const branchSha = git(dev, "rev-parse", "HEAD");

  git(dev, "checkout", "--quiet", "main");
  if (scenario === "clean") commitFile(dev, "other.txt", "other\n", "main moves on");
  else {
    writeFileSync(join(dev, "a.txt"), "main a\n");
    commitFile(dev, "src/c.txt", "main c\n", "main edits a and c");
  }
  git(dev, "push", "--quiet", "origin", "main");
  const mainSha = git(dev, "rev-parse", "HEAD");
  git(root, "clone", "--quiet", origin, repo);

  const cfg: FactoryConfig = {
    ...config,
    repo: { ...config.repo, path: repo, test_command: opts.testCommand ?? ["sh", "-c", "exit 0"] },
  };
  const source = new FakeSource();
  const forge = new GitForge(source);
  // Inside the checkout, as in production (.worktrees): each run clones into its own folder there.
  const sandbox = new RecordingSandbox(join(repo, ".worktrees"));
  const broker = new GitStoreBroker(repo);
  const runner = new FakeRunner({}); // no script: any agent start throws
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  const controller = new ControllerRole({ store, source, forge, auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(), clock, config: cfg, prompts: {
      triage: "T", implement: "I", review: "R",
    }, log: silent, scanner: new PatternEgressScanner(async () => []), toolEnv, awake: new NoKeepAwake(), prRef: (pr) => fakePrRef(pr),
    // The local route, as compose always sets it: a local item without a PR would take it.
    local: { broker: new LocalToolBroker({ store, scanner: cleanScanner, branchPrefix: cfg.branch_prefix, repoPath: repo }), sandbox: new NoOpSandbox(join(root, "local-wt"), undefined, undefined, { local: true }) },
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const event = (head_sha = "h1", base_sha = "b1"): ForgeEvent => ({
    kind: "change_unmergeable", change_ref: "42", head_branch: branch, head_sha, base_sha,
  });
  const remoteSha = () => git(origin, "rev-parse", `refs/heads/${branch}`);
  const updateRuns = async () => (await store.listRuns(id)).filter((r) => r.kind === "update");
  const resolveRuns = async () => (await store.listRuns(id)).filter((r) => r.kind === "resolve");
  /** Puts the item back on waiting for a human merge, as after a person's fix. */
  const waitForMerge = async () => {
    const cur = (await store.getWorkItem(id))!;
    const r = await store.transition({
      id, expected_version: cur.version, actor: system, reason: "test_setup",
      patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" },
    });
    if (!r.ok) throw new Error("transition failed");
  };
  /** A new commit on main that edits `path`; returns its sha. */
  const moveMain = (path: string, content: string) => {
    git(dev, "checkout", "--quiet", "main");
    commitFile(dev, path, content, `main edits ${path}`);
    git(dev, "push", "--quiet", "origin", "main");
    git(repo, "fetch", "--quiet", "origin");
    return git(dev, "rev-parse", "HEAD");
  };
  const reasons = async () =>
    (await store.listStateChanges(id)).map((c) => c.reason).filter((r) => r.startsWith("update_") || r.startsWith("run_") || r === "retry_requested");
  return {
    clock, store, source, forge, sandbox, broker, runner, controller, worker, step, event, id: id as WorkItemId, branch,
    origin, branchSha, mainSha, remoteSha, updateRuns, resolveRuns, reasons, toolEnv, waitForMerge, moveMain,
    /** The update runs' comments, handed to outbound as thread entries (RFC 0015 M7). */
    comments: async () => (await runComments(store, id)).filter((c) => c.marker.includes("factory:update:")),
  };
}

describe("update run: change_unmergeable", () => {
  it("enqueues exactly one update run with the event's key, however often the event arrives", async () => {
    const f = await setup("clean");
    f.forge.queue.push(f.event(), f.event());
    await f.controller.tickIntake();
    f.forge.queue.push(f.event());
    await f.controller.tickIntake();

    const runs = await f.updateRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.idempotency_key).toBe(`${f.id}:update:42:h1:b1`);
    expect((await f.store.listStateChanges(f.id)).filter((c) => c.reason === "update_started")).toHaveLength(1);
    const item = (await f.store.getWorkItem(f.id))!;
    expect(item).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });

    // Delivered again after the run finished: still one run, one update_started.
    await f.step();
    f.forge.queue.push(f.event());
    await f.step();
    expect(await f.updateRuns()).toHaveLength(1);
    expect((await f.store.listStateChanges(f.id)).filter((c) => c.reason === "update_started")).toHaveLength(1);
  });

  it("does nothing for an item that is not waiting for a merge of that PR", async () => {
    const f = await setup("clean");
    const cases = [
      { stage: "REVIEW", blocked_on: "none", blocked_reason: null, change_ref: "42" },
      { stage: "REVIEW", blocked_on: "human", blocked_reason: "max_loops", change_ref: "42" },
      { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", change_ref: "41" },
      { stage: "RUNNING", blocked_on: "none", blocked_reason: null, change_ref: "42" },
      { stage: "CLOSED", blocked_on: "none", blocked_reason: null, change_ref: "42" },
    ] as const;
    for (const patch of cases) {
      const it0 = (await f.store.getWorkItem(f.id))!;
      const r = await f.store.transition({ id: f.id, expected_version: it0.version, patch, actor: system, reason: "test_setup" });
      if (!r.ok) throw new Error("transition failed");
      f.forge.queue.push(f.event());
      await f.controller.tickIntake();
      expect((await f.store.getWorkItem(f.id))!.version, JSON.stringify(patch)).toBe(r.item.version);
    }
    expect(await f.updateRuns()).toHaveLength(0);
  });
});

describe("update run: worker", () => {
  it("a local item with a PR keeps the PR path: its update run reads origin, pushes and comments on the PR (PR #429)", async () => {
    const f = await setup("clean", { localItem: true });
    f.forge.queue.push(f.event());
    await f.step();

    const [run] = await f.updateRuns();
    expect(run).toMatchObject({ status: "succeeded" });
    expect(run!.outcome?.status === "failed" ? run!.outcome.detail : "").not.toContain("git rev-parse:");
    expect(git(f.origin, "rev-list", "--parents", "-n", "1", f.remoteSha()).split(" ").slice(1)).toEqual([f.branchSha, f.mainSha]);
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([1, 1]);
    expect((await f.comments())[0]!).toMatchObject({ number: 42, pr: true });
  });

  it("clean merge with passing tests: pushes the merge commit, comments, stays merge_pending", async () => {
    const f = await setup("clean");
    f.forge.queue.push(f.event());
    await f.step();

    const head = f.remoteSha();
    expect(head).not.toBe(f.branchSha);
    expect(git(f.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([f.branchSha, f.mainSha]);

    // The run stored the merge; outbound pushed it (RFC 0015 M7): the worker wrote nothing to the forge.
    expect(f.broker.stores()).toHaveLength(1);
    expect(f.broker.calls.map((c) => c.name)).toEqual([STORE_BRANCH]);
    expect(f.forge.pushes.map((p) => [p.branch, p.sha])).toEqual([[f.branch, head]]);
    const [run] = await f.updateRuns();
    expect(run).toMatchObject({ status: "succeeded", attempt: 1 });
    expect(run!.acknowledged_at).not.toBeNull();
    const comments = (await f.comments());
    expect(comments).toHaveLength(1);
    expect(comments[0]!).toMatchObject({ number: 42, pr: true, marker: `<!-- factory:update:${run!.id} -->` });
    expect(String(comments[0]!.body)).toContain("updated with main");

    expect((await f.store.getWorkItem(f.id))!).toMatchObject({
      stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending",
    });
    expect(await f.reasons()).toEqual(["update_started", "update_pushed"]);
    const actors = (await f.store.listStateChanges(f.id)).filter((c) => c.reason.startsWith("update_")).map((c) => c.actor.id);
    expect(actors).toEqual(["system:controller", "system:controller"]);

    // No agent; the test command ran in the worktree with the worker's toolEnv and no token.
    expect(f.runner.specs).toHaveLength(0);
    const tests = f.sandbox.execs.filter((e) => e.cmd.join(" ") === "sh -c exit 0");
    expect(tests).toHaveLength(1);
    expect(tests[0]!.env).toEqual(f.toolEnv);
    expect(Object.keys(tests[0]!.env)).not.toContain("GITHUB_TOKEN");
  });

  it("clean merge: the PR body is rebuilt from the last implement run's notes and this run's checks (issue #229)", async () => {
    const f = await setup("clean");
    // A finished implement run that stored its PR notes, as one from after issue #229 does.
    const cur = (await f.store.getWorkItem(f.id))!;
    const queued = await f.store.transition({
      id: f.id, expected_version: cur.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "implement", idempotency_key: "impl-notes" },
    });
    if (!queued.ok) throw new Error("transition failed");
    const impl = (await requestThenTick(f.store, f.clock, "w0", ["implement"]))!;
    await f.store.completeRun(impl.id, impl.lease!.token, {
      status: "succeeded", summary: "", data: { pr_summary: "## In short\n\nthe change", missing: ["the MySQL step"], deviations: [] },
    });
    f.forge.queue.push(f.event());
    await f.step();

    // The refresh is a PR intent behind the push, which outbound delivers (RFC 0015 M7).
    const refresh = f.forge.prOpens;
    expect(refresh).toHaveLength(1);
    expect(refresh[0]!).toMatchObject({ branch: f.branch, base_ref: "main", labels: { "sf: incomplete": true } });
    const body = String(refresh[0]!.body);
    expect(body).toContain("## In short\n\nthe change");
    expect(body).toContain("- **Not done:** the MySQL step");
    expect(body).toContain("Checked before push: `sh -c exit 0` passed");
    expect((await f.comments())).toHaveLength(1);
  });

  it("conflict: no push, a comment listing every conflicting file, and a resolve run starts on its own", async () => {
    const f = await setup("conflict");
    f.forge.queue.push(f.event());
    await f.controller.tickIntake();
    await requestThenTick(f.store, f.clock, () => f.worker.tick()); // the update run only
    await f.controller.tickRuns();

    expect(f.remoteSha()).toBe(f.branchSha);
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([0, 0]);
    // No /resolve needed: RUNNING, unblocked, one automatic resolve run keyed on the base commit and attempt 1.
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({ stage: "RUNNING", blocked_on: "none", blocked_reason: null });
    const resolves = await f.resolveRuns();
    expect(resolves.map((r) => [r.idempotency_key, r.status])).toEqual([[`${f.id}:resolve:auto:${f.mainSha}:1`, "queued"]]);
    const [run] = await f.updateRuns();
    const comments = (await f.comments());
    expect(comments).toHaveLength(1);
    expect(comments[0]!.marker).toBe(`<!-- factory:update:${run!.id} -->`);
    const files = String(comments[0]!.body).split("\n").flatMap((l) => /^- `(.+)`$/.exec(l)?.[1] ?? []);
    expect(files).toEqual(["a.txt", "src/c.txt"]);
    expect(String(comments[0]!.body)).toContain("automatic resolve run");
    // Each conflicting file is recorded once, raising its coordination weight (design §5, 2026-11-03).
    expect(await f.store.conflictCounts(PROJECT_KEY)).toEqual(new Map([["a.txt", 1], ["src/c.txt", 1]]));
    expect(await f.reasons()).toEqual(["update_started"]);
    expect((await f.store.listStateChanges(f.id)).at(-1)).toMatchObject({
      reason: "auto_resolve_started", detail: { base_sha: f.mainSha, attempt: 1, auto_resolve_attempts: 0 },
    });
    expect(f.runner.specs).toHaveLength(0);
  });

  it("a failed automatic resolve starts the next one; after 2 for one base commit the item waits on merge_conflict_pending", async () => {
    const f = await setup("conflict"); // no resolve prompt: every resolve run fails prompt_missing
    f.forge.queue.push(f.event());
    await f.step();

    const resolves = await f.resolveRuns();
    expect(resolves.map((r) => [r.idempotency_key, r.status])).toEqual([
      [`${f.id}:resolve:auto:${f.mainSha}:1`, "failed"],
      [`${f.id}:resolve:auto:${f.mainSha}:2`, "failed"],
    ]);
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({
      stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending",
    });
    const trail = (await f.store.listStateChanges(f.id)).map((c) => c.reason);
    expect(trail.slice(-4)).toEqual(["update_started", "auto_resolve_started", "auto_resolve_retry", "resolve_failed"]);
    expect(f.remoteSha()).toBe(f.branchSha);
    // One comment for the final failure, on the PR, with both counts; none for the first failure.
    const final = f.forge.comments.filter((c) => c.marker.startsWith("<!-- factory:run-failed:"));
    expect(final).toHaveLength(1);
    expect(final[0]!.pr_number).toBe(42);
    expect(final[0]!.marker).toBe(`<!-- factory:run-failed:${resolves[1]!.id} -->`);
    expect(final[0]!.body).toContain("attempt 2 of 2");
    expect(final[0]!.body).toContain("0 resolved automatically, 1 needed a person");
  });

  it("a third unmergeable event for the same base commit starts no run; a new base commit gets its own 2 attempts", async () => {
    const f = await setup("conflict");
    f.forge.queue.push(f.event());
    await f.step();
    expect(await f.resolveRuns()).toHaveLength(2);

    // Back to waiting for a merge (say, a person pushed an unrelated fix); the PR conflicts with the same base again.
    await f.waitForMerge();
    f.forge.queue.push(f.event("h2", "b1"));
    await f.step();
    expect(await f.resolveRuns()).toHaveLength(2);
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" });
    const limit = (await f.store.listStateChanges(f.id)).at(-1)!;
    expect(limit).toMatchObject({ reason: "update_conflict", detail: { base_sha: f.mainSha, auto_resolve_attempts: 2 } });
    const note = f.forge.comments.find((c) => c.marker.startsWith("<!-- factory:auto-resolve-limit:"))!;
    expect(note.pr_number).toBe(42);
    expect(note.body).toContain("0 resolved automatically, 2 needed a person");

    // main moves on: a new base commit, two fresh automatic attempts.
    const newMain = f.moveMain("a.txt", "main a again\n");
    await f.waitForMerge();
    f.forge.queue.push(f.event("h3", "b2"));
    await f.step();
    const keys = (await f.resolveRuns()).map((r) => r.idempotency_key);
    expect(keys.slice(2)).toEqual([`${f.id}:resolve:auto:${newMain}:1`, `${f.id}:resolve:auto:${newMain}:2`]);
  });

  it("applying the same unmergeable update outcome twice enqueues one resolve run", async () => {
    const f = await setup("conflict");
    f.forge.queue.push(f.event());
    await f.controller.tickIntake();
    await requestThenTick(f.store, f.clock, () => f.worker.tick());
    const [run] = await f.updateRuns();
    await f.controller.applyRun(run!);
    await f.controller.applyRun(run!);
    await f.controller.tickRuns();
    expect(await f.resolveRuns()).toHaveLength(1);
    expect((await f.store.listStateChanges(f.id)).filter((c) => c.reason === "auto_resolve_started")).toHaveLength(1);
  });

  it("applying the same failed automatic resolve twice enqueues one next attempt", async () => {
    const f = await setup("conflict");
    f.forge.queue.push(f.event());
    await f.controller.tickIntake();
    await requestThenTick(f.store, f.clock, () => f.worker.tick());
    await f.controller.tickRuns();
    await requestThenTick(f.store, f.clock, () => f.worker.tick()); // resolve attempt 1 fails
    const failed = (await f.resolveRuns())[0]!;
    expect(failed.status).toBe("failed");
    await f.controller.applyRun(failed);
    await f.controller.applyRun(failed);
    expect((await f.resolveRuns()).map((r) => r.idempotency_key)).toEqual([
      `${f.id}:resolve:auto:${f.mainSha}:1`, `${f.id}:resolve:auto:${f.mainSha}:2`,
    ]);
  });

  it("a human /resolve still starts a resolve run past the automatic limit, and does not count toward it", async () => {
    const f = await setup("conflict");
    f.forge.queue.push(f.event());
    await f.step();
    const item = (await f.store.getWorkItem(f.id))!;
    expect(item.blocked_reason).toBe("merge_conflict_pending");
    f.source.queue.push({ kind: "resolve_requested", source: item.source, comment_id: "901", requester: alice, notes: "", pr: null });
    await f.controller.tickIntake();
    const resolves = await f.resolveRuns();
    expect(resolves).toHaveLength(3);
    expect(resolves[2]).toMatchObject({ idempotency_key: `${f.id}:resolve:l0:r1`, status: "queued" });
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({ stage: "RUNNING", blocked_on: "none" });
  });

  it("clean merge but failing tests: no push, merge_conflict_pending, comment says the tests failed", async () => {
    const f = await setup("clean", { testCommand: ["sh", "-c", "exit 1"] });
    f.forge.queue.push(f.event());
    await f.step();

    expect(f.remoteSha()).toBe(f.branchSha);
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([0, 0]);
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({
      stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending",
    });
    const [run] = await f.updateRuns();
    const comments = (await f.comments());
    expect(comments).toHaveLength(1);
    expect(comments[0]!.marker).toBe(`<!-- factory:update:${run!.id} -->`);
    const body = String(comments[0]!.body);
    expect(body).toContain("tests failed on the updated branch");
    expect(body.toLowerCase()).not.toContain("conflict");
    expect(await f.reasons()).toEqual(["update_started", "update_tests_failed"]);
  });

  it("base already in the branch (after our own push): pushes nothing, posts nothing, stays merge_pending", async () => {
    const f = await setup("clean");
    f.forge.queue.push(f.event());
    await f.step();
    const pushed = f.remoteSha();
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([1, 1]);
    expect((await f.comments())).toHaveLength(1);

    // GitHub has not recomputed mergeability yet and reports our new head as unmergeable.
    f.forge.queue.push(f.event("h2", "b1"));
    await f.step();

    const runs = await f.updateRuns();
    expect(runs).toHaveLength(2);
    expect(runs[1]!.outcome).toMatchObject({ status: "succeeded", data: { result: "up_to_date" } });
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([1, 1]);
    expect((await f.comments())).toHaveLength(1);
    expect(f.remoteSha()).toBe(pushed);
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({
      stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending",
    });
  });

  it("a refused store: run fails, run_failed:update:<code>; /retry re-enqueues an update run that then pushes", async () => {
    const f = await setup("clean");
    f.broker.pushError = { error_code: "push_failed", message: "remote rejected" };
    f.forge.queue.push(f.event());
    await f.step();

    let runs = await f.updateRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.outcome).toMatchObject({ status: "failed", error_code: "push_failed" });
    let item = (await f.store.getWorkItem(f.id))!;
    expect(item).toMatchObject({ blocked_on: "human", blocked_reason: "run_failed:update:push_failed", restart_count: 0 });
    expect(f.remoteSha()).toBe(f.branchSha);

    f.broker.pushError = null;
    f.source.queue.push({ kind: "retry_requested", source: item.source, comment_id: "900", requester: alice });
    await f.step();

    runs = await f.updateRuns();
    expect(runs).toHaveLength(2);
    expect(runs[1]!.idempotency_key).toBe(`${f.id}:update:l0:r1`);
    expect(runs[1]).toMatchObject({ status: "succeeded" });
    item = (await f.store.getWorkItem(f.id))!;
    expect(item).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", restart_count: 1 });
    expect(f.remoteSha()).not.toBe(f.branchSha);
    expect(await f.reasons()).toEqual(["update_started", "run_failed", "retry_requested", "update_pushed"]);
  });

  it("origin unreachable: run fails with a git error and blocks on a human", async () => {
    const f = await setup("clean");
    rmSync(f.origin, { recursive: true, force: true });
    f.forge.queue.push(f.event());
    await f.step();

    const [run] = await f.updateRuns();
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: "git_failed" });
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({
      stage: "REVIEW", blocked_on: "human", blocked_reason: "run_failed:update:git_failed",
    });
    expect([f.broker.stores().length, f.forge.pushes.length]).toEqual([0, 0]);
  });

  it("a forge push failure is outbound's retry, not a failed run: the same merge commit is pushed once it goes through", async () => {
    const f = await setup("clean");
    f.forge.pushErrors = [new Error("network_unavailable: could not reach github.com")];
    f.forge.queue.push(f.event());
    await f.step();
    const [run] = await f.updateRuns();
    expect(run).toMatchObject({ status: "succeeded" });
    expect(f.remoteSha()).toBe(f.branchSha);
    expect((await f.store.getWorkItem(f.id))!).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    f.clock.advance(config.retry_max_ms);
    await f.controller.tickOutbox();
    expect(f.forge.pushes).toHaveLength(2);
    expect(f.remoteSha()).toBe(run!.outcome?.status === "succeeded" ? run!.outcome.data.merge_sha : "");
    expect(f.broker.stores()).toHaveLength(1);
  });
});

describe("repo.test_command config", () => {
  const REAL = JSON.parse(readFileSync(resolve("factory.config.json"), "utf8")) as Record<string, unknown> & {
    repo: Record<string, unknown>;
  };

  function root(cfg: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "sf-cfg-"));
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...cfg, store: { type: "sqlite" }, state_dir: "state" }));
    return dir;
  }
  // repo.test_selection needs an npm test command, so a non-npm command goes without it.
  const withTestCommand = (value: unknown) => {
    const { test_selection: _, ...repo } = REAL.repo;
    return { ...REAL, repo: { ...repo, test_command: value } };
  };
  const withoutTestCommand = () => {
    const { test_command: _, ...repo } = REAL.repo;
    return { ...REAL, repo };
  };

  it("the checked-in config sets [\"npm\",\"test\"]", async () => {
    expect(REAL.repo.test_command).toEqual(["npm", "test"]);
    expect((await loadConfig(root(REAL), { platform: "linux" })).config.repo.test_command).toEqual(["npm", "test"]);
  });

  it("defaults to [\"npm\",\"test\"] when the key is absent, and passes a set value through", async () => {
    expect((await loadConfig(root(withoutTestCommand()), { platform: "linux" })).config.repo.test_command).toEqual(["npm", "test"]);
    expect((await loadConfig(root(withTestCommand(["make", "check"])), { platform: "linux" })).config.repo.test_command).toEqual([
      "make", "check",
    ]);
  });

  it("rejects an empty array or a non-string entry at startup", async () => {
    for (const bad of [[], ["npm", 1], "npm test", [""]]) {
      await expect(loadConfig(root(withTestCommand(bad)), { platform: "linux" }), JSON.stringify(bad)).rejects.toThrow(
        /repo\.test_command/,
      );
    }
  });
});
