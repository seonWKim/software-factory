// The local merge check (design §5 Merge check, issue #248): the controller checks each ready-to-merge factory PR
// against the newest base in the factory repo's object store, stores one latest result per item, and starts the
// update run at once on a conflict, keyed as GitHub's change_unmergeable path is. Real git repos for the git side;
// a counting sandbox for the call counts.


import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build } from "../src/compose.js";
import { loadConfig } from "../src/load-config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import type { Sandbox } from "../src/interfaces/sandbox.js";
import { FakeSandbox } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { config, fakeRepoLookup, prompts } from "./helpers/fakes/config.js";
import { issue, system } from "./helpers/store.js";
import { PR, git, repos, pushBranch, pushBase, readyItem, setup, updates, checkoutState, counted } from "./helpers/merge-record.js";

describe("merge check: real git", () => {
  it("a branch that conflicts with a newer base is stored as conflicts with the file names, and the update run starts at once", async () => {
    const { root, repo, other } = repos();
    const sandbox = new NoOpSandbox(join(root, "wt"));
    const { store, controller } = await setup({ sandbox, repo });
    const it1 = await readyItem(store, 1);
    pushBranch(other, it1.id, "a.txt", "one\nTWO-branch\nthree\n");
    pushBase(other, "a.txt", "one\nTWO-base\nthree\n");

    await controller.tickMergeCheck();

    const check = await store.getMergeCheck(it1.id);
    const head = git(other, "rev-parse", `factory/${it1.id}`).trim();
    const base = git(other, "rev-parse", "main").trim();
    expect(check).toMatchObject({ work_item_id: it1.id, mergeable: false, conflicts: ["a.txt"], head_sha: head, base_sha: base });
    expect(typeof check!.checked_at).toBe("string");
    const runs = await updates(store, it1.id);
    expect(runs.map((r) => r.idempotency_key)).toEqual([`${it1.id}:update:${PR}:${head}:${base}`]);
  });

  it("a branch that merges cleanly is stored as mergeable and starts nothing", async () => {
    const { root, repo, other } = repos();
    const { store, controller } = await setup({ sandbox: new NoOpSandbox(join(root, "wt")), repo });
    const it1 = await readyItem(store, 1);
    pushBranch(other, it1.id, "a.txt", "one\nTWO-branch\nthree\n");
    pushBase(other, "b.txt", "bee and more\n");

    await controller.tickMergeCheck();

    expect(await store.getMergeCheck(it1.id)).toMatchObject({ mergeable: true, conflicts: [], base_sha: git(other, "rev-parse", "main").trim() });
    expect(await updates(store, it1.id)).toEqual([]);
  });

  it("leaves the person's working checkout as it was: HEAD, index and working tree", async () => {
    const { root, repo, other } = repos();
    const { store, controller } = await setup({ sandbox: new NoOpSandbox(join(root, "wt")), repo });
    const it1 = await readyItem(store, 1);
    pushBranch(other, it1.id, "a.txt", "one\nTWO-branch\nthree\n");
    pushBase(other, "a.txt", "one\nTWO-base\nthree\n");
    // The person's own state: a staged change, an unstaged change and an untracked file.
    writeFileSync(join(repo, "b.txt"), "staged\n");
    git(repo, "add", "b.txt");
    writeFileSync(join(repo, "a.txt"), "unstaged edit\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const before = checkoutState(repo);

    await controller.tickMergeCheck();

    expect((await store.getMergeCheck(it1.id))?.mergeable).toBe(false);
    expect(checkoutState(repo)).toBe(before);
    expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("an item whose branch is not on origin is skipped", async () => {
    const { root, repo } = repos();
    const { store, controller } = await setup({ sandbox: new NoOpSandbox(join(root, "wt")), repo });
    const it1 = await readyItem(store, 1);
    await controller.tickMergeCheck();
    expect(await store.getMergeCheck(it1.id)).toBeNull();
  });
});

describe("merge check: caching, throttling and the update run", () => {
  it("two refreshes with the same head and base run the git merge check once", async () => {
    const { clock, controller, sandbox } = await counted();
    await controller.tickMergeCheck();
    clock.advance(config.poll_interval_ms);
    await controller.tickMergeCheck();
    expect(sandbox.calls.updateBase).toBe(2);
    expect(sandbox.calls.mergeCheck).toBe(1);
  });

  it("a new base sha is checked again and stored as the one latest result", async () => {
    const { clock, controller, sandbox, store, item } = await counted();
    await controller.tickMergeCheck();
    clock.advance(config.poll_interval_ms);
    sandbox.base = "c".repeat(40);
    sandbox.result = { mergeable: true, conflicts: [] };
    await controller.tickMergeCheck();
    expect(sandbox.calls.mergeCheck).toBe(2);
    expect(await store.listMergeChecks([item.id])).toEqual([expect.objectContaining({ mergeable: true, base_sha: "c".repeat(40) })]);
  });

  it("the base is fetched at most once per poll_interval_ms, however often it is refreshed", async () => {
    const { clock, controller, sandbox } = await counted();
    for (let i = 0; i < 5; i++) {
      await controller.tickMergeCheck();
      clock.advance(config.poll_interval_ms / 10);
    }
    expect(sandbox.calls.updateBase).toBe(1);
    clock.advance(config.poll_interval_ms);
    await controller.tickMergeCheck();
    await controller.tickMergeCheck();
    expect(sandbox.calls.updateBase).toBe(2);
  });

  it("a conflict enqueues one update run across repeated refreshes and the later GitHub change_unmergeable event", async () => {
    const { clock, controller, sandbox, store, item } = await counted();
    for (let i = 0; i < 3; i++) {
      await controller.tickMergeCheck();
      clock.advance(config.poll_interval_ms);
    }
    const head = "a".repeat(40);
    await controller.handleEvent({ kind: "change_unmergeable", change_ref: String(PR), head_branch: `factory/${item.id}`, head_sha: head, base_sha: sandbox.base });
    const runs = await updates(store, item.id);
    expect(runs.map((r) => r.idempotency_key)).toEqual([`${item.id}:update:${PR}:${head}:${sandbox.base}`]);
  });

  it("the GitHub event first, then the local check, still makes one update run", async () => {
    const { controller, sandbox, store, item } = await counted();
    const head = "a".repeat(40);
    await controller.handleEvent({ kind: "change_unmergeable", change_ref: String(PR), head_branch: `factory/${item.id}`, head_sha: head, base_sha: sandbox.base });
    await controller.tickMergeCheck();
    expect((await updates(store, item.id)).length).toBe(1);
    expect((await store.getMergeCheck(item.id))?.mergeable).toBe(false);
  });

  it("a refresh with unchanged shas enqueues nothing and cancels nothing", async () => {
    const { clock, controller, store, item } = await counted();
    await controller.tickMergeCheck();
    const runsBefore = await store.listRuns(item.id);
    const itemBefore = await store.getWorkItem(item.id);
    clock.advance(config.poll_interval_ms);
    await controller.tickMergeCheck();
    expect(await store.listRuns(item.id)).toEqual(runsBefore);
    expect(await store.getWorkItem(item.id)).toEqual(itemBefore);
  });

  it("works with no GitHub source configured", async () => {
    const { controller, store, item, source } = await counted({ source: new FakeSource("local") });
    expect(source.type).toBe("local");
    await controller.tickMergeCheck();
    expect(await store.getMergeCheck(item.id)).toMatchObject({ mergeable: false, conflicts: ["src/x.ts", "src/y.ts"] });
    expect((await updates(store, item.id)).length).toBe(1);
  });

  it("checks ready-to-merge items only", async () => {
    const { controller, store, sandbox } = await counted();
    const { item: other } = await store.createWorkItem(issue(2), system);
    const r = await store.transition({
      id: other.id, expected_version: other.version, actor: system, reason: "seed",
      patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending", change_ref: "8" },
    });
    expect(r.ok).toBe(true);
    sandbox.heads[`factory/${other.id}`] = "d".repeat(40);
    await controller.tickMergeCheck();
    expect(await store.getMergeCheck(other.id)).toBeNull();
    expect(sandbox.calls.mergeCheck).toBe(1);
  });

  it("is off when the sandbox cannot check", async () => {
    const { store, controller } = await setup({ sandbox: new FakeSandbox() });
    const item = await readyItem(store, 1);
    await controller.tickMergeCheck();
    expect(await store.getMergeCheck(item.id)).toBeNull();
  });
});


describe("merge check: composition", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("build() passes the WorkerPool's sandbox instance to the Controller", async () => {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), "sf-merge-compose-"));
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    const plugins = { ...(real.plugins as object), awake: "none" };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...real, max_workers: undefined, store: { type: "sqlite" }, plugins, state_dir: "state", worktrees_dir: "wt" }));
    writeFileSync(join(dir, "secrets.env"), "GITHUB_TOKEN=gh\n");
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets.env"));
    const built = await build(await loadConfig(dir), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      const controllerSandbox = built.controller.kernel.d.sandbox;
      const workerSandbox = (built.worker as unknown as { d: { sandbox: Sandbox } }).d.sandbox;
      expect(controllerSandbox).toBeDefined();
      expect(controllerSandbox).toBe(workerSandbox);
    } finally {
      await built.close();
    }
  });
});

// The UI check at merge (design §4, issue: run check:responsive at merge, not in the sandbox): a merge-check run whose
// merged result changes a path under `repo.ui_check.paths` runs `repo.ui_check.command` after the install command and
