import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { localProject } from "../src/load-config.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { type CliAction, runLocalCli } from "../src/core/local-cli.js";
import type { UserId, WorkerId, WorkItemId } from "../src/shared/types.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { LocalToolBroker } from "../src/impl/broker/local-tool-broker.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { Worker } from "../src/worker/index.js";
import { FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, silent, triageSpec } from "./helpers/fakes/config.js";
import { BACKENDS } from "./helpers/store.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import { tempDir } from "./helpers/temp-dir.js";

// The merge queue's batch check (design 10-event-driven, 2026-12-11): when two or more entries wait and none is being
// checked, one merge-check run merges up to 5 of them in queue order and runs the checks once. Green: each lands as
// its own merge commit, in queue order. A conflicting branch is dropped from the batch and starts its own resolve run.
// Red: the first half is checked as a new batch (bisect) until one entry is blamed; it goes back to its fix run and
// the rest land. The first item always checks alone (it enters an idle queue); the items that queue behind it batch.

const ME = "local:me@example.com" as UserId;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const ident = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
/** Inside the triage spec's allowed paths. */
const DIR = ".github/workflows";
/** Fails exactly when x.yml and y.yml are both there. */
const NOT_BOTH = ["sh", "-c", `test ! -f ${DIR}/x.yml || test ! -f ${DIR}/y.yml`];

/** What the nth implement run adds: a file with its content. */
type Change = readonly [file: string, content: string];

async function factory(backend: (typeof BACKENDS)[number], changes: readonly Change[]) {
  const root = tempDir("sf-merge-batch-");
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", "-A");
  git(repo, ...ident, "commit", "--quiet", "-m", "init");
  git(repo, "checkout", "--quiet", "--detach");

  const project = localProject({ owner: "o", name: "r" });
  const cfg: FactoryConfig = {
    ...config, project, local_only: true,
    repo: { ...config.repo, path: repo, install_command: ["sh", "-c", "exit 0"], test_command: NOT_BOTH },
    merge_queue_depth: 1,
  };
  const clock = new FakeClock();
  const { store } = await backend.make(clock);
  const sandbox = new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true });
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config: cfg, log: silent, scanner: cleanScanner, sandbox, repeated_failure_rule: false,
  });
  let implemented = 0;
  const runner = new FakeRunner({
    triage: () => ({ output: triageSpec }),
    implement: (spec) => {
      const [name, content] = changes[implemented++]!;
      const file = `${DIR}/${name}`;
      mkdirSync(dirname(join(spec.sandbox.workdir, file)), { recursive: true });
      writeFileSync(join(spec.sandbox.workdir, file), content);
      git(spec.sandbox.workdir, "add", "-A");
      git(spec.sandbox.workdir, ...ident, "commit", "--quiet", "-m", `add ${file}`);
      return { output: { summary: `added ${file}`, next_steps: "none" } };
    },
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
    resolve: () => { throw new Error("the resolve agent is not run in this test"); },
  });
  const broker = new LocalToolBroker({ store, scanner: cleanScanner, branchPrefix: cfg.branch_prefix, repoPath: repo });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(), clock, config: cfg, prompts,
    log: silent, scanner: cleanScanner, toolEnv: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" }, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await worker.tick()) await controller.tickRuns();
    await controller.tickRuns();
  };
  let n = 0;
  const cli = (a: CliAction) =>
    runLocalCli({ answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: ME, from: "git user.email" }, project: async () => project.key, read: async () => "the body", newId: () => `id${++n}` }, a);
  const toMergePending = async (title: string) => {
    const id = (await cli({ action: "create", title, bodyFile: "body.md" })).lines[0] as WorkItemId;
    await step();
    await cli({ action: "command", command: "approve", id, text: "" });
    await step();
    await step();
    expect(await store.getWorkItem(id)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
    return id;
  };
  const merge = (id: WorkItemId) => cli({ action: "command", command: "merge", id, text: "" });
  /** Every item approved for a merge, in order, then the whole queue run to its end. */
  const mergeAll = async (ids: readonly WorkItemId[]) => {
    for (const id of ids) await merge(id);
    await controller.tickCommands();
    await step();
    await step();
  };
  const entriesOf = async (id: WorkItemId) => (await controller.unit("merge-queue")).entries(id);
  const checkRuns = async (...ids: WorkItemId[]) =>
    (await Promise.all(ids.map((id) => store.listRuns(id)))).flat().filter((r) => r.kind === "merge-check");
  return { repo, store, controller, worker, step, toMergePending, merge, mergeAll, entriesOf, checkRuns };
}

type Factory = Awaited<ReturnType<typeof factory>>;

/** The batch runs (key `:batch:`) of the items, with their branch count and result. */
async function batchRuns(f: Factory, ids: WorkItemId[]) {
  return (await f.checkRuns(...ids)).filter((r) => r.idempotency_key.includes(":batch:")).map((r) => ({
    branches: (r.input?.merge_check as { branches: string[] }).branches.length,
    result: r.outcome?.status === "succeeded" ? r.outcome.data.result : (r.outcome?.status ?? r.status),
  }));
}

/** The files each first-parent commit of main added over its first parent, oldest first (a merge commit has two parents). */
function landed(repo: string): { merge: boolean; files: string[] }[] {
  return git(repo, "rev-list", "--first-parent", "--reverse", "main").split("\n").slice(1).map((c) => ({
    merge: git(repo, "rev-list", "--parents", "-n", "1", c).split(" ").length === 3,
    files: git(repo, "diff", "--name-only", `${c}^1`, c).split("\n").filter(Boolean).map((f) => f.slice(DIR.length + 1)),
  }));
}

for (const backend of BACKENDS) {
  describe(`merge queue batch (${backend.name})`, { timeout: 180_000 }, () => {
    it("3 green items land after one test run, each as its own merge commit, in queue order", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["c.yml", "c\n"], ["d.yml", "d\n"]]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      await f.mergeAll([a, b, c, d]);

      // a was checked alone; b, c and d waited behind it and were checked together by one run.
      expect(await batchRuns(f, [a, b, c, d])).toEqual([{ branches: 3, result: "green" }]);
      expect((await f.checkRuns(a, b, c, d))).toHaveLength(2);
      expect(landed(f.repo)).toEqual([a, b, c, d].map((_, i) => ({ merge: true, files: [`${"abcd"[i]}.yml`] })));
      for (const id of [a, b, c, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      for (const id of [b, c, d]) expect((await f.entriesOf(id)).map((e) => e.state)).toEqual(["merged"]);
    });

    it("a conflicting item leaves the batch and gets a resolve run; the other items land", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["shared.yml", "b\n"], ["shared.yml", "c\n"], ["d.yml", "d\n"]]);
      const [a, b, c, d] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c"), await f.toMergePending("d")] as const;
      await f.mergeAll([a, b, c, d]);

      const runs = await batchRuns(f, [a, b, c, d]);
      expect(runs).toEqual([{ branches: 3, result: "green" }]);
      const dropped = (await f.checkRuns(d)).find((r) => r.idempotency_key.includes(":batch:"))?.outcome;
      expect(dropped?.status === "succeeded" ? dropped.data.dropped : null).toEqual([expect.objectContaining({ conflicts: [`${DIR}/shared.yml`] })]);
      for (const id of [a, b, d]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      expect(landed(f.repo).map((l) => l.files)).toEqual([["a.yml"], ["shared.yml"], ["d.yml"]]);
      // c left the queue and its own resolve run started (the item is not merged).
      expect((await f.entriesOf(c)).map((e) => e.state)).toEqual(["removed"]);
      expect((await f.store.listRuns(c)).some((r) => r.kind === "resolve")).toBe(true);
      expect(await f.store.getWorkItem(c)).toMatchObject({ merge_sha: null });
    });

    it("one red item in a batch of 4 is found by bisect and sent back to its fix run; the other 3 land", async () => {
      // y breaks the checks only together with x, which is ahead of it in the batch.
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["x.yml", "x\n"], ["y.yml", "y\n"], ["e.yml", "e\n"]]);
      const [a, b, x, y, e] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("x"), await f.toMergePending("y"), await f.toMergePending("e")] as const;
      await f.mergeAll([a, b, x, y, e]);

      const runs = await batchRuns(f, [a, b, x, y, e]);
      expect(runs).toContainEqual({ branches: 4, result: "red" });
      expect(runs.length).toBeGreaterThan(1);
      expect(await f.store.getWorkItem(y)).toMatchObject({ stage: "RUNNING", loop_count: 1, merge_sha: null });
      expect((await f.store.listStateChanges(y)).map((c) => c.reason)).toContain("merge_check_failed");
      expect((await f.entriesOf(y)).map((en) => en.state)).toEqual(["removed"]);
      for (const id of [a, b, x, e]) expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
      expect(landed(f.repo).map((l) => l.files.join())).toEqual(["a.yml", "b.yml", "x.yml", "e.yml"]);
    });

    it("a single waiting item is checked alone, with no batch", async () => {
      const f = await factory(backend, [["a.yml", "a\n"]]);
      const a = await f.toMergePending("a");
      await f.mergeAll([a]);
      const runs = await f.checkRuns(a);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.idempotency_key).not.toContain(":batch:");
      expect((runs[0]!.input?.merge_check as { branches: string[] }).branches).toHaveLength(1);
      expect((await f.entriesOf(a)).map((e) => ({ state: e.state, batch_id: e.batch_id }))).toEqual([{ state: "merged", batch_id: null }]);
      expect(await f.store.getWorkItem(a)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    });

    it("the batch is stored on the entries: a repeated or second queue step continues it, queuing its run once", async () => {
      const f = await factory(backend, [["a.yml", "a\n"], ["b.yml", "b\n"], ["c.yml", "c\n"]]);
      const [a, b, c] = [await f.toMergePending("a"), await f.toMergePending("b"), await f.toMergePending("c")] as const;
      const queue = await f.controller.unit("merge-queue");
      for (const id of [a, b, c]) await f.merge(id);
      await f.controller.tickCommands();
      // Drive a's solo check and landing until b and c wait as one batch.
      let batchId: string | null = null;
      for (let i = 0; i < 40 && batchId === null; i++) {
        await f.worker.tick();
        await f.controller.tickRuns();
        batchId = (await f.entriesOf(b))[0]?.batch_id ?? null;
      }
      expect(batchId).not.toBeNull();
      await Promise.all([queue.queueStep(), queue.queueStep()]);
      await queue.queueStep();
      const entries = await Promise.all([b, c].map(async (id) => (await f.entriesOf(id))[0]!));
      expect(entries.map((e) => e.state)).toEqual(["checking", "checking"]);
      expect(new Set(entries.map((e) => e.batch_id))).toEqual(new Set([batchId]));
      expect(new Set(entries.map((e) => e.run_key)).size).toBe(1);
      expect(await batchRuns(f, [a, b, c])).toHaveLength(1);
    });
  });
}
