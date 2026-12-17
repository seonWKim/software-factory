import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { localProject } from "../../src/load-config.js";
import type { FactoryConfig } from "../../src/shared/config-types.js";
import { type CliAction, runLocalCli } from "../../src/core/local-cli.js";
import type { UserId, WorkerId, WorkItemId } from "../../src/shared/types.js";
import { OwnerAuth } from "../../src/core/authorize.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { LocalToolBroker } from "../../src/impl/broker/local-tool-broker.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import { LocalSource } from "../../src/impl/source/local-source.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { Worker } from "../../src/worker/index.js";
import { FakeRunner, MemoryStorage } from "./fakes/runner.js";
import { cleanScanner, config, prompts, silent, triageSpec } from "./fakes/config.js";
import type { BACKENDS } from "./store.js";
import { answersDetail, splitAnswers } from "../../src/shared/command-notes.js";
import { tempDir } from "./temp-dir.js";
import { requestThenTick } from "./request-then-tick.js";

// A local factory over a real git repo (no remote) whose nth implement run commits one given file: the merge queue's
// batch and migration clash tests drive items to merge_pending with it and then run the queue.

const ME = "local:me@example.com" as UserId;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const ident = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
/** Inside the triage spec's allowed paths. */
export const DIR = ".github/workflows";
/** Fails exactly when x.yml and y.yml are both there. */
const NOT_BOTH = ["sh", "-c", `test ! -f ${DIR}/x.yml || test ! -f ${DIR}/y.yml`];

/** What the nth implement run adds: a file (in DIR, or a path from the root) with its content. */
type Change = readonly [file: string, content: string];

export async function factory(backend: (typeof BACKENDS)[number], changes: readonly Change[], allowed: readonly string[] = []) {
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
    triage: () => ({ output: { ...triageSpec, allowed_paths: [...triageSpec.allowed_paths, ...allowed] } }),
    implement: (spec) => {
      const [name, content] = changes[implemented++]!;
      const file = name.includes("/") ? name : `${DIR}/${name}`;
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
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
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
  const checkRuns = async (...ids: readonly WorkItemId[]) =>
    (await Promise.all(ids.map((id) => store.listRuns(id)))).flat().filter((r) => r.kind === "merge-check");
  /** A commit on main made outside the queue (the repo's HEAD stays detached). */
  const commitOnMain = (file: string, content: string) => {
    git(repo, "checkout", "--quiet", "main");
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), content);
    git(repo, "add", "-A");
    git(repo, ...ident, "commit", "--quiet", "-m", `main: ${file}`);
    git(repo, "checkout", "--quiet", "--detach");
  };
  return { commitOnMain, repo, store, clock, controller, worker, step, toMergePending, merge, mergeAll, entriesOf, checkRuns };
}

export type Factory = Awaited<ReturnType<typeof factory>>;

/** The batch runs (key `:batch:`) of the items, with their branch count and result. */
export async function batchRuns(f: Factory, ids: readonly WorkItemId[]) {
  return (await f.checkRuns(...ids)).filter((r) => r.idempotency_key.includes(":batch:")).map((r) => ({
    branches: (r.input?.merge_check as { branches: string[] }).branches.length,
    result: r.outcome?.status === "succeeded" ? r.outcome.data.result : (r.outcome?.status ?? r.status),
  }));
}

/** The files each first-parent commit of main added over its first parent, oldest first (a merge commit has two parents). */
export function landed(repo: string): { merge: boolean; files: string[] }[] {
  return git(repo, "rev-list", "--first-parent", "--reverse", "main").split("\n").slice(1).map((c) => ({
    merge: git(repo, "rev-list", "--parents", "-n", "1", c).split(" ").length === 3,
    files: git(repo, "diff", "--name-only", `${c}^1`, c).split("\n").filter(Boolean).map((f) => f.slice(DIR.length + 1)),
  }));
}
