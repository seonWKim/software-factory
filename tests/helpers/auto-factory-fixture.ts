import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { FactoryConfig } from "../../src/shared/config-types.js";
import { LiveSettings, baseFromConfig } from "../../src/core/settings.js";
import type { Tier, UserId, WorkerId, WorkItemId } from "../../src/shared/types.js";
import type { Sandbox } from "../../src/shared/sandbox.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { Worker } from "../../src/worker/index.js";
import { cleanScanner, config, prompts, silent, triageSpec } from "./fakes/config.js";
import { FakeRunner, MemoryStorage } from "./fakes/runner.js";
import { newStore } from "./store.js";
import { localProject } from "../../src/load-config.js";
import { type CliAction, runLocalCli } from "../../src/core/local-cli.js";
import { IMPROVER } from "../../src/core/improver.js";
import { AUTO_ACTOR } from "../../src/shared/policy.js";
import type { ChildRestart } from "../../src/shared/updater.js";
import { OwnerAuth } from "../../src/core/authorize.js";
import { LocalToolBroker } from "../../src/impl/broker/local-tool-broker.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import { LocalForge } from "../../src/impl/forge/local-forge.js";
import { LocalSource } from "../../src/impl/source/local-source.js";
import { parseModeArgs, runSettings } from "../../src/settings-cmd.js";
import { answersDetail, splitAnswers } from "../../src/shared/command-notes.js";
import { seedMergeRecord } from "./merge-record.js";
import { tempDir } from "./temp-dir.js";
import { requestThenTick } from "./request-then-tick.js";

// Auto mode (design 03-risk, issue #444): a local factory over a real git repo, as in local-merge-flow.test.ts, with the
// live settings read from the store each tick. The mode is flipped after the controller is built, so every test also
// shows a running controller reading the new mode at its next tick, with no restart. Each factory starts with a met
// merge record for the review's tier (50 clean merges), so the tier rule lets its change merge unless a test says otherwise.

export const ME = "local:me@example.com" as UserId;
export const DEV = "local:dev@example.com" as UserId;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const ident = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
export const commitIn = (dir: string, files: Record<string, string>, msg: string) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-A");
  git(dir, ...ident, "commit", "--quiet", "-m", msg);
};
/** A check that passes everywhere except on a merge commit (the merge queue's merge-check run checks one). */
export const FAILS_ON_MERGE = ["sh", "-c", "git rev-parse -q --verify HEAD^2 >/dev/null && exit 1; exit 0"];
const OK = ["sh", "-c", "exit 0"];
/**
 * A UI check that passes on the merge check's merged commit (its subject ends in "(merge check)") and runs `script`
 * anywhere else, such as on the new base tip after an automatic merge: the change lands, and the red-main check fails.
 */
export const uiAfterMerge = (script: string) => ["sh", "-c", `git log -1 --format=%s | grep -q '(merge check)$' && exit 0; ${script}`];
/** Whether the run folder `dir` is checked out at the tip of `repo`'s main: the batched full suite's run (design 03-risk), not a merge check's merged commit or an implement run's branch. */
export const onBaseTip = (repo: string, dir: string) => git(dir, "rev-parse", "HEAD") === git(repo, "rev-parse", "main");
/** A change to a `repo.ui_check` path ("web/"), so the merge check and the red-main check after its merge run the UI check. */
export const UI_CHANGE = { allowed_paths: ["web/"], files_to_change: ["web/app.css"] };

export interface Opts {
  /** The triage answer, over triageSpec. */
  spec?: Record<string, unknown>;
  /** The review's tier. */
  reviewTier?: number;
  test_command?: string[];
  /** Wraps the controller's sandbox (the worker keeps the real one); `clock` is the factory's. */
  controllerSandbox?: (s: NoOpSandbox, clock: FakeClock) => Sandbox;
  /** Wraps the worker's sandbox, which runs the batched full suite on main (design 03-risk); `clock` is the factory's. */
  workerSandbox?: (s: NoOpSandbox, clock: FakeClock) => Sandbox;
  /** The text the `n`th implement run (1-based, across items) writes to the spec's file; default "changed\n". */
  change?: (n: number) => string;
  config?: Partial<FactoryConfig>;
  /** The supervisor's restart list the alarm step reads. */
  restarts?: () => Promise<readonly ChildRestart[]>;
  /** `repo.ui_check`: run at merge on a change to its paths, and on the new base tip after an automatic merge. */
  ui_check?: FactoryConfig["repo"]["ui_check"];
  /** The review tier's merge record seeded before the change (seedMergeRecord); default 50 clean merges, a met rule. */
  record?: { merges?: number; bad?: number };
  /** The work the implement run reports as not done (an incomplete change, issue #229). */
  missing?: readonly string[];
}

export async function autoFactory(opts: Opts = {}) {
  const root = tempDir("sf-auto-");
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  commitIn(repo, { "README.md": "hi\n" }, "init");
  git(repo, "checkout", "--quiet", "-b", "work");

  const project = localProject({ owner: "o", name: "r" });
  const spec = { ...triageSpec, ...opts.spec };
  const file = String((spec.files_to_change as string[])[0]);
  const cfg: FactoryConfig = {
    ...config,
    project,
    local_only: true,
    // The batched full suite on main (design 03-risk) runs after every merge here, at the step after it lands.
    repo: { ...config.repo, path: repo, install_command: OK, test_command: opts.test_command ?? OK, full_suite_every_merges: 1, ...(opts.ui_check ? { ui_check: opts.ui_check } : {}) },
    ...opts.config,
  };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  await seedMergeRecord(store, clock, { tier: (opts.reviewTier ?? 2) as Tier, ...opts.record });
  const auth = new OwnerAuth(store);
  const sandbox = new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true });
  const settings = new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store });
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth, clock, config: cfg, log: silent, scanner: cleanScanner,
    sandbox: opts.controllerSandbox ? opts.controllerSandbox(sandbox, clock) : sandbox, repeated_failure_rule: false, settings,
    check_env: { PATH: process.env.PATH ?? "" }, links: new LocalForge(cfg.branch_prefix, null), ...(opts.restarts ? { restarts: opts.restarts } : {}),
  });
  let implemented = 0;
  const runner = new FakeRunner({
    triage: () => ({ output: spec }),
    implement: (s) => {
      commitIn(s.sandbox.workdir, { [file]: opts.change?.(++implemented) ?? "changed\n" }, "the change");
      return { output: { summary: "done", next_steps: "none", ...(opts.missing ? { missing: opts.missing } : {}) } };
    },
    review: () => ({ output: { verdict: "pass", tier: opts.reviewTier ?? 2, findings: [], summary: "s" } }),
  });
  const broker = new LocalToolBroker({ store, scanner: cleanScanner, branchPrefix: cfg.branch_prefix, repoPath: repo });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox: opts.workerSandbox ? opts.workerSandbox(sandbox, clock) : sandbox, runner, broker, storage: new MemoryStorage(), clock, config: cfg, prompts, log: silent,
    scanner: cleanScanner, toolEnv: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" }, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
    // The full suite's poll step (the role runs it each poll interval) queues its run; the worker runs it (and the run on
    // a reverted tip), the controller applies each result, then what its red main filed.
    await (await controller.unit("local-merge")).fullSuiteStep();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  let n = 0;
  const cli = (user: UserId, a: CliAction) =>
    runLocalCli({ answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user, from: "git user.email" }, project: async () => project.key, read: async () => "the body", newId: () => `id${++n}` }, a);
  const create = async () => (await cli(ME, { action: "create", title: "A change", bodyFile: "b.md" })).lines[0] as WorkItemId;
  /** An item the improve run files for a recurring failure (design §7), through the local source as the improver. */
  const fileAsImprover = async () => {
    const source = await new LocalSource(store).fileIssue({
      project: project.key, requester_id: IMPROVER.id as UserId, title: "Recurring failure", body: "the runs", marker: "<!-- factory:improve:k:ir_1 -->",
    });
    return (await store.getWorkItemBySource(source.type, source.id))!.id;
  };
  /** A person's `/approve` of the implement run the Rule of Two held after auto mode's approval, then a step. */
  const approveRun = async (id: WorkItemId) => {
    expect(await store.getWorkItem(id)).toMatchObject({ stage: "RUNNING", blocked_on: "human", blocked_reason: "rule_of_two" });
    expect((await cli(ME, { action: "command", command: "approve", id, text: "" })).code).toBe(0);
    await step();
  };
  /** `factory mode <mode> [--project o/r]` as `who`, with the local auth plugin's approve_merge check. */
  const mode = async (m: string, who: UserId = ME, ...rest: string[]) => {
    const action = parseModeArgs([m, ...rest]);
    if ("error" in action) throw new Error(action.error);
    return runSettings({
      store, base: baseFromConfig(cfg), repo: { owner: "o", name: "r" }, actor: who, resolveProject: async () => project,
      mayApproveMerge: async () => {
        const d = await auth.authorize({ user_id: who }, "approve_merge", { kind: "project", id: project.key });
        return d.allow ? null : d.reason;
      },
    }, action);
  };
  const setting = (key: string, value: unknown) => store.setSettingOverride({ key, project: "", value: JSON.stringify(value), actor: ME });
  const messages = async (id: WorkItemId, prefix: string) => (await store.listItemMessages(id)).filter((m) => m.marker.startsWith(prefix)).map((m) => m.body);
  const changes = async (id: WorkItemId) => store.listStateChanges(id);
  const modeRows = async () => (await store.listSettingChanges(50)).filter((c) => c.key === "mode");
  return { repo, store, controller, step, cli, create, fileAsImprover, approveRun, mode, setting, messages, changes, modeRows, project, clock, cfg };
}

export const AUTO = { kind: "system", id: AUTO_ACTOR };

/** Auto mode was set back to manual once, by `system:auto`, with one `auto_stopped` alert of `cause`. */
export const stopped = async (f: Awaited<ReturnType<typeof autoFactory>>, cause: string) => {
  const rows = await f.modeRows();
  expect(rows.map((r) => [r.new_value, r.actor])).toEqual([['"manual"', AUTO_ACTOR], ['"auto"', ME]]);
  const alerts = (await f.store.listAlerts({ limit: 10 })).filter((a) => a.pattern === "auto_stopped");
  expect(alerts.map((a) => a.error_code)).toEqual([cause]);
};
