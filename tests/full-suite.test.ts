import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { FULL_SUITE_CURSOR, type UntestedMerge, batchText, fullSuiteDue, parseState } from "../src/controller/units/local-merge/full-suite.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// The batched full suite on main (design 03-risk, owner decision 2026-12-05): the merge check runs only the tests a
// change reaches, so the full check list runs on the local base tip once N merges are untested or the oldest
// untested merge is T minutes old, whichever comes first. A failure is red main, naming the batch.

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
  writeFileSync(join(repo, file), text);
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", `change ${file}`);
  return git(repo, "rev-parse", "HEAD");
};

/** A controller over a local repo whose check command logs each run and fails while `red` exists in the tree. */
async function factory(every: number, wait: number) {
  const root = mkdtempSync(join(tmpdir(), "sf-full-suite-"));
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  commit(repo, "README.md", "hi\n");
  git(repo, "checkout", "--quiet", "--detach");
  const log = join(root, "ran.log");
  writeFileSync(log, "");
  const checks = ["sh", "-c", `echo checks >> '${log}'; if test -f red; then echo 'FAIL  tests/a.test.ts > breaks'; exit 1; fi`];
  const cfg: FactoryConfig = {
    ...config, project: localProject({ owner: "o", name: "r" }), local_only: true,
    repo: { ...config.repo, path: repo, install_command: ["true"], test_command: checks, full_suite_every_merges: every, full_suite_max_wait_minutes: wait },
  };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config: cfg, log: silent, scanner: cleanScanner,
    sandbox: new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true }), repeated_failure_rule: false,
    settings: new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store }), check_env: { PATH: process.env.PATH ?? "" },
    links: new LocalForge(cfg.branch_prefix, null),
  });
  const lm = await controller.unit("local-merge");
  /** A commit on main noted as a landed merge of item `wi_<n>`. */
  const land = async (n: number, file = `f${n}.txt`) => {
    git(repo, "checkout", "--quiet", "main");
    const sha = commit(repo, file, `${n}\n`);
    git(repo, "checkout", "--quiet", "--detach");
    await lm.noteMerge({ id: `wi_${n}` as WorkItemId, project: cfg.project.key }, sha);
    return sha;
  };
  return {
    store, clock, lm, land, project: cfg.project.key,
    runs: () => readFileSync(log, "utf8").split("\n").filter((l) => l === "checks").length,
    state: async () => parseState(await store.getCursor(FULL_SUITE_CURSOR)),
  };
}

describe("the full suite poll step", { timeout: 60_000 }, () => {
  it("N reached: no run until the Nth merge, then one run on the tip that empties the batch; a second step runs nothing", async () => {
    const f = await factory(2, 60);
    await f.land(1);
    await f.lm.fullSuiteStep();
    expect(f.runs()).toBe(0);
    const tip = await f.land(2);
    await f.lm.fullSuiteStep();
    expect(f.runs()).toBe(1);
    expect(await f.state()).toEqual({ project: f.project, tested: tip, merges: [], claim: null });
    await f.lm.fullSuiteStep();
    expect(f.runs()).toBe(1);
  });

  it("T reached: one merge runs once its age reaches the wait; neither reached runs nothing", async () => {
    const f = await factory(5, 60);
    await f.land(1);
    f.clock.advance(59 * 60_000);
    await f.lm.fullSuiteStep();
    expect(f.runs()).toBe(0);
    f.clock.advance(60_000);
    await f.lm.fullSuiteStep();
    expect(f.runs()).toBe(1);
    expect((await f.state()).merges).toEqual([]);
  });

  it("red: a red_main alert on the tip naming every untested merge of the batch, and its host test slot is given back", async () => {
    const f = await factory(2, 60);
    const first = await f.land(1);
    const bad = await f.land(2, "red");
    await f.lm.fullSuiteStep();
    const red = (await f.store.listAlerts({ limit: 10 })).filter((a) => a.pattern === "red_main");
    expect(red.map((a) => a.pattern_key)).toEqual([`red_main:${bad}`]);
    const text = String(JSON.parse(red[0]!.detail!).text);
    expect(text).toContain(`\`${first.slice(0, 12)}\` (wi_1), \`${bad.slice(0, 12)}\` (wi_2)`);
    expect(await f.store.takeTestSlot({ holder: "full-suite" as never, cap: 1, lease_ms: 1 })).toBe(true);
  });

  it("a merge noted twice, or one the suite already tested, joins the batch once or not at all", async () => {
    const f = await factory(5, 60);
    const sha = await f.land(1);
    await f.lm.noteMerge({ id: "wi_1" as WorkItemId, project: f.project }, sha);
    expect((await f.state()).merges.map((m) => m.sha)).toEqual([sha]);
  });
});
