import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import type { WorkItem, WorkerId } from "../src/shared/types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeAuth, FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, recordingLog } from "./helpers/fakes/config.js";
import { git, gitTemplate } from "./helpers/git-fixture.js";
import { GitPushBroker, RecordingSandbox, commitFile, spec as baseSpec } from "./helpers/pre-push-harness.js";
import { issue, newStore, system } from "./helpers/store.js";
import { pipeline } from "./helpers/harness.js";
import { RunFailure } from "../src/worker/support.js";
import { Worker } from "../src/worker/runner.js";
import { bothChangedSources, isGeneratedPath, onlyGenerated, rebuildGenerated, takeGenerated, withoutGenerated } from "../src/worker/generated.js";
import { checkConfigKeys } from "../src/config-keys.js";
import { coordinationConfig } from "../src/core/config.js";
import { DEFAULT_COORDINATION, coordinationCost, pathWeight } from "../src/core/coordination.js";

const GEN = ["docs/api/openapi.json", "web/src/api/generated.ts"];
const S = { ...DEFAULT_COORDINATION, generated: GEN };

describe("generated files weigh nothing", () => {
  it("a generated path weighs 0, keeps its conflict count, and a folder entry covers files under it", () => {
    const conflicts = new Map([["docs/api/openapi.json", 5], ["gen/a.ts", 4]]);
    expect(pathWeight("docs/api/openapi.json", conflicts, S)).toMatchObject({ weight: 0, conflicts: 5 });
    expect(pathWeight("gen/a.ts", conflicts, { ...S, generated: ["gen/"] }).weight).toBe(0);
    expect(pathWeight("docs/api/openapi.json", conflicts, DEFAULT_COORDINATION).weight).toBeGreaterThan(0);
  });

  it("two items sharing only generated files have no shared paths and cost 0", () => {
    const conflicts = new Map([["web/src/api/generated.ts", 9]]);
    const r = coordinationCost([...GEN, "src/a.ts"], [...GEN, "src/b.ts"], conflicts, S);
    expect(r).toEqual({ shared: [], cost: 0 });
    expect(coordinationCost(GEN, GEN, conflicts, DEFAULT_COORDINATION).cost).toBeGreaterThanOrEqual(2.5);
  });

  it("a malformed entry fails with a message naming generated; absent is off", () => {
    for (const generated of ["x", [""], [1], {}]) {
      expect(() => coordinationConfig({ generated })).toThrow(/generated/);
      expect(() => checkConfigKeys({ generated })).toThrow(/generated/);
    }
    expect(coordinationConfig({}).generated).toBeUndefined();
    expect(coordinationConfig({ generated: GEN }).generated).toEqual(GEN);
  });

  it("factory.config.json lists the two API files", () => {
    const cfg = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8"));
    expect(cfg.generated).toEqual(expect.arrayContaining(GEN));
  });
});

const CMD = ["npm", "run", "gen:api"];

/** A worker with only what generated.ts reads: the config, a sandbox that records its commands, git and MergeIO fakes. */
function fake(opts: { command?: string[]; fail?: string[]; stages?: Record<string, string | null>; git?: Record<string, string> } = {}) {
  const ran: string[] = [];
  const gitCalls: string[] = [];
  const written: Record<string, string> = {};
  const envs: Record<string, string>[] = [];
  const exec = async (_h: unknown, argv: string[], o: { env: Record<string, string> }) => {
    ran.push(argv.join(" "));
    envs.push(o.env);
    return { exit_code: opts.fail?.includes(argv.join(" ")) ? 3 : 0, stdout: "", stderr: "" };
  };
  const w = {
    cfg: {
      coordination: { ...S, ...(opts.command ? { generated_command: opts.command } : {}) },
      repo: { install_command: ["npm", "ci"] }, run_timeout_ms: 1000,
    },
    d: { sandbox: { exec }, toolEnv: { PATH: "/bin" } },
    slotEnv: () => ({ SF_WORKER_INDEX: "2" }),
    mergeIO: () => ({
      stage: async (path: string) => opts.stages?.[path] ?? null,
      write: async (path: string, text: string) => { written[path] = text; },
    }),
    gitRaw: async (_h: unknown, args: string[]) => {
      gitCalls.push(args.join(" "));
      return { exit_code: 0, stdout: opts.git?.[args.join(" ")] ?? "", stderr: "" };
    },
    git: async (_h: unknown, args: string[]) => opts.git?.[args.join(" ")] ?? "",
  };
  return { w: w as never, ran, envs, gitCalls, written };
}

describe("generated conflicts are rebuilt, not merged by hand", () => {
  it("the path test covers an entry and a folder entry; withoutGenerated drops them", () => {
    const f = fake({ command: CMD });
    expect(isGeneratedPath(f.w, "docs/api/openapi.json")).toBe(true);
    expect(isGeneratedPath(f.w, "src/a.ts")).toBe(false);
    expect(withoutGenerated(f.w, [...GEN, "src/a.ts"])).toEqual(["src/a.ts"]);
    const folder = { cfg: { coordination: { ...S, generated: ["gen/"] } } } as never;
    expect(isGeneratedPath(folder, "gen/x/y.ts")).toBe(true);
  });

  it("takes the branch side of generated files only; another file stays for the agent", async () => {
    const f = fake({ command: CMD, stages: { "docs/api/openapi.json": "branch", "web/src/api/generated.ts": "branch ts" } });
    const r = await takeGenerated(f.w, {} as never, [...GEN, "src/a.ts"]);
    expect(r).toEqual({ taken: GEN, rest: ["src/a.ts"] });
    expect(f.written).toEqual({ "docs/api/openapi.json": "branch", "web/src/api/generated.ts": "branch ts" });
    expect(onlyGenerated(f.w, GEN)).toBe(true);
    expect(onlyGenerated(f.w, [...GEN, "src/a.ts"])).toBe(false);
  });

  it("with no generated_command nothing is taken: the agent gets every conflict as today", async () => {
    const f = fake({ stages: { "docs/api/openapi.json": "branch" } });
    expect(await takeGenerated(f.w, {} as never, GEN)).toEqual({ taken: [], rest: GEN });
    expect(f.written).toEqual({});
    expect(onlyGenerated(f.w, GEN)).toBe(false);
    await rebuildGenerated(f.w, {} as never, []);
    expect(f.ran).toEqual([]);
  });

  it("the install step runs, then the command, then the generated paths are staged", async () => {
    const f = fake({ command: CMD });
    await rebuildGenerated(f.w, {} as never, GEN);
    expect(f.ran).toEqual(["npm ci", "npm run gen:api"]);
    expect(f.gitCalls).toEqual(GEN.map((p) => `add -A -- ${p}`));
    for (const env of f.envs) expect(env).toEqual({ PATH: "/bin", SF_WORKER_INDEX: "2" });
  });

  it("a failing command aborts the merge, stages nothing and names the command and its exit code", async () => {
    const f = fake({ command: CMD, fail: ["npm run gen:api"] });
    const err = await rebuildGenerated(f.w, {} as never, GEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunFailure);
    expect((err as RunFailure).message).toMatch(/npm run gen:api.*exited 3/);
    expect(f.gitCalls.some((c) => c.endsWith("merge --abort"))).toBe(true);
    expect(f.gitCalls.some((c) => c.startsWith("add"))).toBe(false);
  });

  it("a failing install aborts the merge before the command runs", async () => {
    const f = fake({ command: CMD, fail: ["npm ci"] });
    await expect(rebuildGenerated(f.w, {} as never, GEN)).rejects.toThrow(/npm ci/);
    expect(f.ran).toEqual(["npm ci"]);
    expect(f.gitCalls.some((c) => c.endsWith("merge --abort"))).toBe(true);
  });

  it("the merge check rebuilds when the base and the branch each changed a file outside the generated list", async () => {
    const git = (head: string[], ref: string[]) => ({
      "merge-base HEAD origin/b": "fork\n",
      "diff --name-only -z --no-renames fork HEAD": head.join("\0"),
      "diff --name-only -z --no-renames fork origin/b": ref.join("\0"),
    });
    const both = fake({ command: CMD, git: git(["src/a.ts"], ["src/b.ts"]) });
    expect(await bothChangedSources(both.w, {} as never, "origin/b")).toBe(true);
    const oneSide = fake({ command: CMD, git: git(["docs/api/openapi.json"], ["src/b.ts"]) });
    expect(await bothChangedSources(oneSide.w, {} as never, "origin/b")).toBe(false);
    const off = fake({ git: git(["src/a.ts"], ["src/b.ts"]) });
    expect(await bothChangedSources(off.w, {} as never, "origin/b")).toBe(false);
  });

  it("a generated conflict is not recorded as a learned conflict; none left: no store call", async () => {
    const calls: { paths: readonly string[] }[] = [];
    const self = { cfg: { coordination: S }, d: { store: { recordConflicts: async (c: { paths: readonly string[] }) => { calls.push(c); } }, log: { warn: () => {} } } };
    const item = { id: "wi_1", project: "p" } as never;
    await Worker.prototype.recordConflicts.call(self as never, item, "sha", [...GEN, "src/a.ts"]);
    await Worker.prototype.recordConflicts.call(self as never, item, "sha", GEN);
    expect(calls.map((c) => c.paths)).toEqual([["src/a.ts"]]);
  });

  it("generated_command must be a non-empty argv of non-empty strings; absent is off; this repo sets it", () => {
    for (const generated_command of ["npm run gen:api", [], [""], [1], {}]) {
      expect(() => coordinationConfig({ generated_command })).toThrow(/generated_command/);
    }
    expect(coordinationConfig({}).generated_command).toBeUndefined();
    expect(coordinationConfig({ generated_command: CMD }).generated_command).toEqual(CMD);
    expect(() => checkConfigKeys({ generated_command: CMD })).not.toThrow();
    const cfg = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8"));
    expect(cfg.generated_command).toEqual(CMD);
  });
});

// The merge paths on real git with fakes: a FakeRunner stands in for the model, and a shell script for
// `npm run gen:api`: it writes both generated files from the sources (src/*.src).
const GEN_SH = "mkdir -p docs/api web/src/api && cat src/*.src > docs/api/openapi.json && cat src/*.src > web/src/api/generated.ts";
const GEN_CMD = ["sh", "-c", GEN_SH];
const regen = (dir: string) => execFileSync("sh", ["-c", GEN_SH], { cwd: dir });

/** Writes `files` (and regenerates when a source changed), then commits everything. */
function commitAll(dir: string, files: Record<string, string>, msg: string): string {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  regen(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", msg);
  return git(dir, "rev-parse", "HEAD").trim();
}

/** A bare origin whose main has src/a.txt, src/s.src and both generated files built from it, and the factory checkout. */
const genRepos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "README.md", "hi\n", "init");
  commitFile(dev, "src/a.txt", "a\n", "add a");
  commitAll(dev, { "src/s.src": "s\n" }, "add the source and its generated files");
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
});

/**
 * One implement run: the implementer adds src/x.src (and edits src/a.txt with `editA`) and regenerates; while it
 * works main adds src/y.src (and edits src/a.txt) and regenerates, so both generated files conflict. `merge` is the
 * conflict step's agent, called only when the worker asks for one.
 */
async function syncRun(o: { command?: string[]; editA?: boolean; merge?: (wd: string, s: AgentRunSpec) => void }) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const root = genRepos.copy();
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  const repo = join(root, "repo");
  const cfg: FactoryConfig = {
    ...config,
    repo: { ...config.repo, path: repo, install_commands: [["sh", "-c", "true", "install"]], test_command: ["true"], check_commands: [["sh", "-c", "! grep -rqs '^<<<<<<<' src docs web", "markers"]] },
    coordination: { ...S, ...(o.command ? { generated_command: o.command } : {}) },
  };
  const sandbox = new RecordingSandbox(join(repo, ".worktrees"));
  const conflictSteps: { prompt: string; execsBefore: number }[] = [];
  let mainSha = "";
  const reply = { output: { summary: "changed it", next_steps: "none" } };
  const runner = new FakeRunner({
    triage: () => ({ output: { ...baseSpec, allowed_paths: ["src/", ...GEN] } }),
    implement: (s) => {
      if (s.prompt.includes("## Merge conflicts")) {
        conflictSteps.push({ prompt: s.prompt, execsBefore: sandbox.execs.length });
        o.merge?.(s.sandbox.workdir, s);
        return reply;
      }
      commitAll(s.sandbox.workdir, { "src/x.src": "x\n", ...(o.editA ? { "src/a.txt": "a from the branch\n" } : {}) }, "branch adds x");
      git(dev, "pull", "--quiet", "--ff-only", "origin", "main");
      mainSha = commitAll(dev, { "src/y.src": "y\n", ...(o.editA ? { "src/a.txt": "a from main\n" } : {}) }, "main adds y");
      git(dev, "push", "--quiet", "origin", "main");
      return reply;
    },
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const source = new FakeSource();
  const broker = new GitPushBroker();
  const log = recordingLog();
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  const controller = new ControllerRole({ store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config: cfg, log, scanner: cleanScanner });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(), clock, config: cfg,
    prompts: { triage: "T", implement: "I", review: "R", resolve: "S" }, log, scanner: cleanScanner, toolEnv, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await worker.tick()) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(5);
  source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
  await step();
  source.queue.push({ kind: "spec_approved", source: src, comment_id: "500", approver: alice });
  await step();
  const item = (await store.getWorkItemBySource("github_issue", src.id))!;
  const branch = `refs/heads/factory/${item.id}`;
  /** A checkout of the pushed branch; `fresh` is whether running the command there changes nothing. */
  const pushed = () => {
    const out = join(root, "check");
    git(root, "clone", "--quiet", "--branch", `factory/${item.id}`, origin, out);
    regen(out);
    return { dir: out, fresh: git(out, "status", "--porcelain").trim() === "" };
  };
  /** Whether any ref on origin other than main holds main's new commit, i.e. a merge was committed and stored. */
  const mergeStored = () => git(origin, "for-each-ref", "--format=%(refname)").split("\n").filter((r) => r && r !== "refs/heads/main")
    .some((r) => { try { git(origin, "merge-base", "--is-ancestor", mainSha, r); return true; } catch { return false; } });
  const runs = (await store.listRuns(item.id as WorkItem["id"])).filter((r) => r.kind === "implement");
  return { item, branch, origin, store, sandbox, runner, conflictSteps, pushed, mergeStored, runs, mainSha: () => mainSha };
}

const at = (execs: { cmd: string }[], p: (c: string) => boolean, from = 0) => execs.findIndex((e, i) => i >= from && p(e.cmd));
const lastAt = (execs: { cmd: string }[], p: (c: string) => boolean) => execs.map((e) => p(e.cmd)).lastIndexOf(true);
const isGen = (c: string) => c === GEN_CMD.join(" ");
const isMergeCommit = (c: string) => c.includes("commit --no-edit");

describe("the implement sync rebuilds generated files (real git, fake model and command)", { timeout: 60_000 }, () => {
  it("a conflict only in the two generated files merges with no model call, and the result equals a fresh run of the command", async () => {
    const f = await syncRun({ command: GEN_CMD });
    expect(f.item.stage).toBe("REVIEW");
    expect(f.conflictSteps).toEqual([]);
    expect(f.runner.specs.map((s) => s.role).filter((r) => r === "resolve")).toEqual([]);
    const out = f.pushed();
    expect(out.fresh).toBe(true);
    expect(readFileSync(join(out.dir, "docs/api/openapi.json"), "utf8")).toBe("s\nx\ny\n");
    // install, then the command, then the merge commit
    const ex = f.sandbox.execs;
    const gen = at(ex, isGen);
    expect(gen).toBeGreaterThan(at(ex, (c) => c.startsWith("sh -c true install")));
    expect(at(ex, isMergeCommit, gen)).toBeGreaterThan(gen);
    expect(await f.store.conflictCounts(f.item.project)).toEqual(new Map());
  });

  it("a failing command stops the merge with a message naming it, and no half-merged generated file is committed", async () => {
    const failing = ["sh", "-c", "echo boom; exit 4"];
    const f = await syncRun({ command: failing });
    const run = f.runs[0]!;
    expect(run.outcome?.status).toBe("failed");
    expect(JSON.stringify(run.outcome)).toContain("echo boom; exit 4");
    expect(JSON.stringify(run.outcome)).toMatch(/exit(ed)? (code )?4/);
    expect(f.conflictSteps).toEqual([]);
    expect(f.mergeStored()).toBe(false);
  });

  it("a generated file and another file conflict: only the other goes to the agent, and the command runs after its resolution, before the commit", async () => {
    const f = await syncRun({
      command: GEN_CMD, editA: true,
      merge: (wd) => { writeFileSync(join(wd, "src/a.txt"), "a merged\n"); git(wd, "add", "--", "src/a.txt"); },
    });
    expect(f.item.stage).toBe("REVIEW");
    expect(f.conflictSteps).toHaveLength(1);
    const prompt = f.conflictSteps[0]!.prompt;
    expect(prompt).toContain("- `src/a.txt`");
    expect(prompt).not.toContain("- `docs/api/openapi.json`");
    expect(prompt).not.toContain("- `web/src/api/generated.ts`");
    const ex = f.sandbox.execs;
    const gen = at(ex, isGen, f.conflictSteps[0]!.execsBefore);
    expect(gen).toBeGreaterThanOrEqual(f.conflictSteps[0]!.execsBefore);
    expect(lastAt(ex, isMergeCommit)).toBeGreaterThan(gen);
    const out = f.pushed();
    expect(out.fresh).toBe(true);
    expect(readFileSync(join(out.dir, "src/a.txt"), "utf8")).toBe("a merged\n");
    // Only the hand-merged file is a learned conflict.
    expect([...(await f.store.conflictCounts(f.item.project)).keys()]).toEqual(["src/a.txt"]);
  });

  it("with no generated_command the generated files go to the agent as before, and the command never runs", async () => {
    const f = await syncRun({ editA: true, merge: (wd) => { writeFileSync(join(wd, "src/a.txt"), "a merged\n"); regen(wd); git(wd, "add", "-A"); } });
    expect(f.item.stage).toBe("REVIEW");
    expect(f.conflictSteps).toHaveLength(1);
    expect(f.conflictSteps[0]!.prompt).toContain("- `docs/api/openapi.json`");
    expect(f.sandbox.execs.some((e) => isGen(e.cmd))).toBe(false);
  });
});

/**
 * One merge-check run on the fake sandbox. Since their fork, HEAD (the base) changed `base` and the merged branch
 * changed `branch`; `conflicts` is what the branch merge leaves unmerged (none: it merges cleanly).
 */
async function mergeCheckRun(o: { command?: string[]; fails?: number; base: string[]; branch: string[]; conflicts?: string[] }) {
  const f = await pipeline({ config: { repo: { ...config.repo, check_commands: [["npm", "test"]] }, coordination: { ...S, ...(o.command ? { generated_command: o.command } : {}) } } });
  f.sandbox.conflicts = o.conflicts ?? [];
  if (o.command) f.sandbox.exits = { [o.command.join(" ")]: o.fails ?? 0 };
  const exec = f.sandbox.exec.bind(f.sandbox);
  f.sandbox.exec = async (h, cmd, eo) => {
    const args = cmd.join(" ");
    const r = await exec(h, cmd, eo);
    if (o.conflicts?.length && args.includes(" merge --no-ff ")) return { ...r, exit_code: 1 };
    if (/^git merge-base HEAD origin\//.test(args)) return { ...r, stdout: "fork\n" };
    const to = args.match(/^git diff --name-only -z --no-renames fork (\S+)$/)?.[1];
    if (to) return { ...r, stdout: (to === "HEAD" ? o.base : o.branch).map((p) => `${p}\0`).join("") };
    // The branch side of a conflicted file (MergeIO stage 2): its index entry, then its blob.
    const listed = args.match(/^git ls-files -s -z -- (\S+)$/)?.[1];
    if (listed) return { ...r, stdout: `100644 ${"b".repeat(40)} 2\t${listed}\0` };
    if (args === `git cat-file blob ${"b".repeat(40)}`) return { ...r, stdout: "branch\n" };
    if (args === "git hash-object -w --stdin") return { ...r, stdout: `${"c".repeat(40)}\n` };
    return r;
  };
  const { item } = await f.store.createWorkItem(issue(7), system);
  const moved = await f.store.transition({
    id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
    enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
  });
  if (!moved.ok) throw new Error("setup");
  expect(await f.w1.tick()).toBe(true);
  const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
  return { commands: f.sandbox.commands, data: outcome?.status === "succeeded" ? outcome.data : {} };
}

describe("the merge check rebuilds generated files before its checks (fake sandbox)", () => {
  const order = (commands: string[]) => commands.filter((c) => c === "npm ci" || c === GEN_CMD.join(" ") || c === "npm test");

  it("the base and the branch each changed sources: install, then the command, then the checks", async () => {
    const r = await mergeCheckRun({ command: GEN_CMD, base: ["src/a.ts"], branch: ["src/b.ts", ...GEN] });
    expect(order(r.commands)).toEqual(["npm ci", GEN_CMD.join(" "), "npm test"]);
    expect(r.data.result).toBe("green");
  });

  it("only one side changed sources, or no generated_command: no rebuild", async () => {
    expect(order((await mergeCheckRun({ command: GEN_CMD, base: GEN, branch: ["src/b.ts"] })).commands)).toEqual(["npm ci", "npm test"]);
    expect(order((await mergeCheckRun({ base: ["src/a.ts"], branch: ["src/b.ts"] })).commands)).toEqual(["npm ci", "npm test"]);
  });

  it("a conflict only in generated files takes the branch side and rebuilds; with no command it stays red", async () => {
    const r = await mergeCheckRun({ command: GEN_CMD, base: GEN, branch: GEN, conflicts: GEN });
    expect(order(r.commands)).toEqual(["npm ci", GEN_CMD.join(" "), "npm test"]);
    expect(r.data.result).toBe("green");
    expect((await mergeCheckRun({ base: GEN, branch: GEN, conflicts: GEN })).data).toMatchObject({ result: "red", why: "conflict" });
  });

  it("a failing command is a red result before any check runs", async () => {
    const r = await mergeCheckRun({ command: GEN_CMD, fails: 4, base: ["src/a.ts"], branch: ["src/b.ts"] });
    expect(r.data.result).toBe("red");
    expect(r.commands).not.toContain("npm test");
  });
});
