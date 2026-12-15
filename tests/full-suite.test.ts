import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localProject } from "../src/load-config.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { WorkItemId } from "../src/shared/types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { LiveSettings, baseFromConfig } from "../src/core/settings.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { LocalForge } from "../src/impl/forge/local-forge.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { LocalToolBroker } from "../src/impl/broker/local-tool-broker.js";
import { Worker } from "../src/worker/index.js";
import type { UserId, WorkerId } from "../src/shared/types.js";
import { FULL_SUITE_CURSOR, type UntestedMerge, batchText, fullSuiteDue, parseState } from "../src/controller/units/local-merge/full-suite.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, silent } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// The batched full suite on main (design 03-risk, owner decision 2026-12-05): the merge check runs only the tests a
// change reaches, so the full check list runs on the local base tip once N merges are untested or the oldest
// untested merge is T minutes old, whichever comes first. A failure is red main, naming the batch. The controller's
// poll step only queues the run (a merge-check run with `full_suite`); a worker runs the suite, and the controller
// applies the result on a later poll, so the poll never waits on the suite.

const merge = (n: number, at: string): UntestedMerge => ({ sha: `${n}`.repeat(40).slice(0, 40), item: `wi_${n}`, at });

describe("fullSuiteDue", () => {
  const T0 = Date.parse("2026-12-05T00:00:00.000Z");
  const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

  it("N reached: the Nth untested merge makes it due, the one before does not", () => {
    const four = [1, 2, 3, 4].map((n) => merge(n, at(0)));
    expect(fullSuiteDue(four, T0 + 60_000, 5, 60)).toBeNull();
    expect(fullSuiteDue([...four, merge(5, at(1))], T0 + 60_000, 5, 60)).toBe("5 untested merges (repo.full_suite_every_merges is 5)");
  });

  it("T reached: one untested merge is due once the oldest is T minutes old, not a minute before", () => {
    const one = [merge(1, at(0))];
    expect(fullSuiteDue(one, T0 + 59 * 60_000, 5, 60)).toBeNull();
    expect(fullSuiteDue(one, T0 + 60 * 60_000, 5, 60)).toBe("the oldest untested merge landed 60 minutes ago (repo.full_suite_max_wait_minutes is 60)");
  });

  it("neither reached, or no untested merge, is not due", () => {
    expect(fullSuiteDue([merge(1, at(0)), merge(2, at(10))], T0 + 30 * 60_000, 5, 60)).toBeNull();
    expect(fullSuiteDue([], T0 + 600 * 60_000, 1, 1)).toBeNull();
  });

  it("names the batch oldest first, so the culprit is among the named merges", () => {
    expect(batchText([merge(1, at(0)), merge(2, at(1))])).toBe(
      "the untested merges in this batch (the culprit is among them, oldest first): `111111111111` (wi_1), `222222222222` (wi_2)",
    );
  });
});

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const commit = (repo: string, file: string, text: string) => {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", `change ${file}`);
  return git(repo, "rev-parse", "HEAD");
};

/**
 * A controller and a worker over a local repo whose check command logs each run and fails while `red` exists in the
 * tree, and whose UI check (on `web/`) logs `ui`.
 */
async function factory(every: number, wait: number) {
  const root = tempDir("sf-full-suite-");
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  commit(repo, "README.md", "hi\n");
  git(repo, "checkout", "--quiet", "--detach");
  const log = join(root, "ran.log");
  writeFileSync(log, "");
  const checks = ["sh", "-c", `echo checks >> '${log}'; if test -f red; then echo 'FAIL  tests/a.test.ts > breaks'; exit 1; fi`];
  const cfg: FactoryConfig = {
    ...config, project: localProject({ owner: "o", name: "r" }), local_only: true,
    repo: {
      ...config.repo, path: repo, install_command: ["true"], test_command: checks, ui_check: { command: ["sh", "-c", `echo ui >> '${log}'`], paths: ["web/"] },
      full_suite_every_merges: every, full_suite_max_wait_minutes: wait,
    },
  };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const sandbox = new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true });
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config: cfg, log: silent, scanner: cleanScanner,
    sandbox, repeated_failure_rule: false,
    settings: new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store }), check_env: { PATH: process.env.PATH ?? "" },
    links: new LocalForge(cfg.branch_prefix, null),
  });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner: new FakeRunner({}), storage: new MemoryStorage(), clock, config: cfg, prompts, log: silent,
    broker: new LocalToolBroker({ store, scanner: cleanScanner, branchPrefix: cfg.branch_prefix, repoPath: repo }),
    scanner: cleanScanner, toolEnv: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" }, awake: new NoKeepAwake(),
  });
  const lm = await controller.unit("local-merge");
  /** A commit on main noted as a landed merge of a new item; returns the commit and the item. */
  const land = async (n: number, file = `f${n}.txt`) => {
    const { item } = await store.createWorkItem({ ...issue(n), source: { type: "local", id: `l${n}`, link: "" }, project: cfg.project.key }, system);
    git(repo, "checkout", "--quiet", "main");
    const sha = commit(repo, file, `${n}\n`);
    git(repo, "checkout", "--quiet", "--detach");
    await lm.noteMerge(item, sha);
    return { sha, id: item.id };
  };
  /** The worker runs what is queued, and the controller applies each finished run. */
  const work = async () => {
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const ran = () => readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
  return {
    store, clock, lm, land, work, repo, project: cfg.project.key,
    runs: () => ran().filter((l) => l === "checks").length, ran,
    state: async () => parseState(await store.getCursor(FULL_SUITE_CURSOR)),
    queued: async (id: WorkItemId) => (await store.listRuns(id)).filter((r) => r.kind === "merge-check" && r.input?.merge_check?.full_suite),
  };
}

describe("the full suite poll step", { timeout: 60_000 }, () => {
  it("the poll step only queues the run: nothing runs until a worker claims it, then its result empties the batch", async () => {
    const f = await factory(2, 60);
    await f.land(1);
    const { sha: tip, id } = await f.land(2);
    await f.lm.fullSuiteStep();
    // Queued, not run: the controller's poll returned without running a check.
    expect(f.runs()).toBe(0);
    const [run] = await f.queued(id);
    expect(run).toMatchObject({ status: "queued", input: { merge_check: { base_ref: "main", branches: [], full_suite: { tip, ui: false } } } });
    expect((await f.state()).run?.id).toBe(run!.id);
    await f.work();
    expect(f.runs()).toBe(1);
    expect(await f.state()).toEqual({ project: f.project, tested: tip, merges: [], run: null, seq: 1 });
    expect((await f.store.listRuns(id)).find((r) => r.id === run!.id)?.acknowledged_at).not.toBeNull();
    // Nothing untested: a later poll queues nothing.
    await f.lm.fullSuiteStep();
    await f.work();
    expect(f.runs()).toBe(1);
  });

  it("N reached: no run until the Nth merge; two poll steps (another replica) queue one run", async () => {
    const f = await factory(2, 60);
    const one = await f.land(1);
    await f.lm.fullSuiteStep();
    expect(await f.queued(one.id)).toEqual([]);
    const two = await f.land(2);
    await f.lm.fullSuiteStep();
    await f.lm.fullSuiteStep();
    expect(await f.queued(two.id)).toHaveLength(1);
    await f.work();
    expect(f.runs()).toBe(1);
  });

  it("T reached: one merge runs once its age reaches the wait; neither reached runs nothing", async () => {
    const f = await factory(5, 60);
    await f.land(1);
    f.clock.advance(59 * 60_000);
    await f.lm.fullSuiteStep();
    await f.work();
    expect(f.runs()).toBe(0);
    f.clock.advance(60_000);
    await f.lm.fullSuiteStep();
    await f.work();
    expect(f.runs()).toBe(1);
    expect((await f.state()).merges).toEqual([]);
  });

  it("red: a red_main alert on the tip naming every untested merge of the batch", async () => {
    const f = await factory(2, 60);
    const first = await f.land(1);
    const bad = await f.land(2, "red");
    await f.lm.fullSuiteStep();
    await f.work();
    const red = (await f.store.listAlerts({ limit: 10 })).filter((a) => a.pattern === "red_main");
    expect(red.map((a) => a.pattern_key)).toEqual([`red_main:${bad.sha}`]);
    const text = String(JSON.parse(red[0]!.detail!).text);
    expect(text).toContain(`\`sh -c echo checks`);
    expect(text).toContain(`\`${first.sha.slice(0, 12)}\` (${first.id}), \`${bad.sha.slice(0, 12)}\` (${bad.id})`);
  });

  it("merges noted while the run is queued stay for the next batch; the run checks the tip it was queued on", async () => {
    const f = await factory(1, 60);
    const one = await f.land(1);
    await f.lm.fullSuiteStep();
    const later = await f.land(2);
    await f.lm.fullSuiteStep();
    await f.work();
    expect(await f.state()).toMatchObject({ tested: one.sha, merges: [expect.objectContaining({ sha: later.sha })], run: null });
    await f.lm.fullSuiteStep();
    await f.work();
    expect(await f.state()).toMatchObject({ tested: later.sha, merges: [] });
    expect(f.runs()).toBe(2);
  });

  it("a cancelled run frees the batch: the next poll queues a new run, which tests it", async () => {
    const f = await factory(1, 60);
    const one = await f.land(1);
    await f.lm.fullSuiteStep();
    const item = (await f.store.getWorkItem(one.id))!;
    expect((await f.store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "test_cancel", patch: {}, cancel_queued_runs: true })).ok).toBe(true);
    await f.work();
    expect(f.runs()).toBe(0);
    expect((await f.state()).run).toBeNull();
    await f.lm.fullSuiteStep();
    await f.work();
    expect(await f.queued(one.id)).toHaveLength(2);
    expect(await f.state()).toMatchObject({ tested: one.sha, merges: [], run: null });
  });

  it("the UI check runs when the files changed since the last tested tip touch its paths, not otherwise", async () => {
    const f = await factory(1, 60);
    await f.land(1, "web/a.css");
    await f.lm.fullSuiteStep();
    await f.work();
    // The first batch: the tip's own change touches web/, so the UI check runs after the checks.
    expect(f.ran()).toEqual(["checks", "ui"]);
    const two = await f.land(2, "src/x.ts");
    await f.lm.fullSuiteStep();
    expect((await f.queued(two.id))[0]!.input?.merge_check?.full_suite?.ui).toBe(false);
    await f.work();
    expect(f.ran()).toEqual(["checks", "ui", "checks"]);
  });

  it("a merge noted twice, or one the suite already tested, joins the batch once or not at all", async () => {
    const f = await factory(5, 60);
    const { sha, id } = await f.land(1);
    await f.lm.noteMerge({ id, project: f.project }, sha);
    expect((await f.state()).merges.map((m) => m.sha)).toEqual([sha]);
  });

  const stops = async (f: Awaited<ReturnType<typeof factory>>) => (await f.store.listAlerts({ limit: 50 })).filter((a) => a.pattern === "auto_stopped");
  const autoMode = (f: Awaited<ReturnType<typeof factory>>) =>
    f.store.setSettingOverride({ key: "mode", project: "", value: JSON.stringify("auto"), actor: "local:me@example.com" as UserId });

  it("red on a tip main has moved past: the alert on that tip, no stop, the batch kept, and the next poll queues the current tip", async () => {
    const f = await factory(1, 60);
    await autoMode(f);
    const bad = await f.land(1, "red");
    await f.lm.fullSuiteStep();
    // Main moves on (a fix) while the run is queued.
    git(f.repo, "checkout", "--quiet", "main");
    git(f.repo, "rm", "--quiet", "red");
    const fix = commit(f.repo, "fix.txt", "fix\n");
    git(f.repo, "checkout", "--quiet", "--detach");
    await f.work();
    const red = (await f.store.listAlerts({ limit: 50 })).filter((a) => a.pattern === "red_main");
    expect(red.map((a) => a.pattern_key)).toEqual([`red_main:${bad.sha}`]);
    expect(await stops(f)).toEqual([]);
    expect(await f.state()).toMatchObject({ merges: [expect.objectContaining({ sha: bad.sha })], run: null });
    // The next poll queues one run on the current tip, which is green.
    await f.lm.fullSuiteStep();
    const runs = await f.queued(bad.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.input?.merge_check?.full_suite?.tip).toBe(fix);
    await f.work();
    expect(await stops(f)).toEqual([]);
    expect(await f.state()).toMatchObject({ tested: fix, merges: [], run: null });
  });

  it("red on the current base tip still stops auto mode", async () => {
    const f = await factory(1, 60);
    await autoMode(f);
    await f.land(1, "red");
    await f.lm.fullSuiteStep();
    await f.work();
    expect((await stops(f)).map((a) => a.error_code)).toEqual(["red_main"]);
  });
});
