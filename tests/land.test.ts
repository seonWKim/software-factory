import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localProject } from "../src/load-config.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { UserId, WorkerId } from "../src/shared/types.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { LocalToolBroker } from "../src/impl/broker/local-tool-broker.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { Worker } from "../src/worker/index.js";
import { LAND_REQUESTED, landBranch } from "../src/controller/units/land/land-request.js";
import { landPost, uiLand } from "../src/ui/land-api.js";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { Withholder } from "../src/ui/withhold.js";
import type { ServerDeps } from "../src/ui/server.js";
import { FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, silent } from "./helpers/fakes/config.js";
import { BACKENDS } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// `factory land <branch>` (design 10-event-driven, the merge queue): a hand-built branch gets a local item approved by the
// owner, enters the merge queue through the land unit, and lands only after its merge check is green. Over a real git repo.

const ME = "local:me@example.com" as UserId;
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const ident = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

async function factory(backend: (typeof BACKENDS)[number], test: string[] = ["sh", "-c", "exit 0"]) {
  const root = tempDir("sf-land-");
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", "-A");
  git(repo, ...ident, "commit", "--quiet", "-m", "init");
  git(repo, "checkout", "--quiet", "--detach");
  /** A hand-built branch off the base: one commit writing `file`. */
  const branch = (name: string, file: string, text: string, from = "main") => {
    git(repo, "branch", name, from);
    git(repo, "worktree", "add", "--quiet", join(root, `wt-${name.replace(/\W/g, "-")}`), name);
    const dir = join(root, `wt-${name.replace(/\W/g, "-")}`);
    writeFileSync(join(dir, file), text);
    git(dir, "add", "-A");
    git(dir, ...ident, "commit", "--quiet", "-m", `${name}: ${file}`);
  };

  const project = localProject({ owner: "o", name: "r" });
  const cfg: FactoryConfig = { ...config, project, local_only: true, repo: { ...config.repo, path: repo, install_command: ["sh", "-c", "exit 0"], test_command: test } };
  const clock = new FakeClock();
  const { store } = await backend.make(clock);
  const sandbox = new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true });
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config: cfg, log: silent, scanner: cleanScanner, sandbox, repeated_failure_rule: false,
  });
  const broker = new LocalToolBroker({ store, scanner: cleanScanner, branchPrefix: cfg.branch_prefix, repoPath: repo });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner: new FakeRunner({ review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }) }), broker, storage: new MemoryStorage(), clock, config: cfg, prompts,
    log: silent, scanner: cleanScanner, toolEnv: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" }, awake: new NoKeepAwake(),
  });
  // The CLI's wiring: the sandbox's local reads on the factory repo.
  const gitReads = { head: (b: string) => sandbox.localBranch({ repo, branch: b }), conflicts: (b: string) => sandbox.localConflicts({ repo, base_ref: "main", branch: b }) };
  const deps = { store, git: gitReads, user: ME, project: project.key, base: "main" };
  /** The land unit's own tick step (the decide schedule runs it every tick_ms) and then the merge queue's. */
  const tickLand = async () => {
    await (await controller.unit("land")).landStep();
    await (await controller.unit("merge-queue")).queueStep();
  };
  const step = async () => {
    await tickLand();
    await controller.tickIntake();
    await controller.tickRuns();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  return { repo, store, controller, deps, step, tickLand, branch, sandbox, project };
}

for (const backend of BACKENDS) {
  describe(`factory land (${backend.name})`, { timeout: 120_000 }, () => {
    it("creates an owner-approved item, reviews it first, enters it in the merge queue, and lands it only after a green merge check", async () => {
      const f = await factory(backend);
      f.branch("hand/one", "one.txt", "1\n");
      const r = await landBranch(f.deps, { branch: "hand/one", title: "Land one" });
      expect(r).toMatchObject({ ok: true, created: true });
      if (!r.ok) return;
      // Review first (the approved decision): waiting for its review run, not yet for its merge.
      expect(await f.store.getWorkItem(r.id)).toMatchObject({ title: "Land one", head_branch: "hand/one", change_ref: null, stage: "REVIEW", blocked_on: "none", requester_id: ME });
      const requested = (await f.store.listStateChanges(r.id)).at(-1)!;
      expect(requested).toMatchObject({ reason: LAND_REQUESTED, actor: { kind: "user", id: ME } });
      expect((await f.store.listRuns(r.id)).map((x) => [x.kind, x.status])).toEqual([["review", "queued"]]);

      const mainBefore = git(f.repo, "rev-parse", "main");
      const queue = await f.controller.unit("merge-queue");
      await f.tickLand();
      expect(await queue.entries(r.id)).toEqual([]);
      // The review runs and passes; the next tick enters the item in the queue.
      await f.step();
      expect((await f.store.listStateChanges(r.id)).map((c) => c.reason)).toContain("review_passed");
      await f.tickLand();
      // In the queue (checking), approved by the owner, and the base has not moved: the check has not been green yet.
      expect((await queue.entries(r.id)).map((e) => e.state)).toEqual(["checking"]);
      expect((await f.store.listStateChanges(r.id)).find((c) => c.reason === "merge_requested")).toMatchObject({ actor: { kind: "user", id: ME } });
      expect(git(f.repo, "rev-parse", "main")).toBe(mainBefore);

      await f.step();
      const run = (await f.store.listRuns(r.id)).find((x) => x.kind === "merge-check")!;
      expect(run.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
      expect(await f.store.getWorkItem(r.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed", merge_sha: git(f.repo, "rev-parse", "main") });
      expect(git(f.repo, "ls-tree", "-r", "--name-only", "main").split("\n")).toContain("one.txt");
    });

    it("a branch whose merge check is red never lands", async () => {
      const f = await factory(backend, ["sh", "-c", "test ! -f bad.txt"]);
      f.branch("hand/bad", "bad.txt", "x\n");
      const r = await landBranch(f.deps, { branch: "hand/bad" });
      expect(r.ok).toBe(true);
      const mainBefore = git(f.repo, "rev-parse", "main");
      // The review, then the queue and its merge check.
      await f.step();
      await f.step();
      expect(git(f.repo, "rev-parse", "main")).toBe(mainBefore);
      if (r.ok) expect((await f.store.listRuns(r.id)).find((x) => x.kind === "merge-check")?.outcome).toMatchObject({ status: "succeeded", data: { result: "red" } });
      if (r.ok) expect(await f.store.getWorkItem(r.id)).not.toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    });

    it("refuses a branch that conflicts with the base at once, naming the files, and stores nothing", async () => {
      const f = await factory(backend);
      f.branch("hand/conflict", "README.md", "mine\n");
      // The base then changes README.md too.
      f.branch("hand/other", "README.md", "other\n");
      git(f.repo, "update-ref", "refs/heads/main", git(f.repo, "rev-parse", "hand/other"));
      const r = await landBranch(f.deps, { branch: "hand/conflict" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error).toContain("does not merge cleanly into the local `main`");
      expect(r.error).toContain("- `README.md`");
      expect(await f.store.listWorkItemsWhere({ stage: "REVIEW", limit: 10 })).toEqual([]);
    });

    it("refuses a branch that does not exist", async () => {
      const f = await factory(backend);
      expect(await landBranch(f.deps, { branch: "nope" })).toMatchObject({ ok: false, error: expect.stringContaining("no local branch `nope`") });
    });

    it("running it twice for the same branch head adds one entry; a new head is a new item", async () => {
      const f = await factory(backend, ["sh", "-c", "exit 0"]);
      f.branch("hand/twice", "two.txt", "2\n");
      const a = await landBranch(f.deps, { branch: "hand/twice" });
      const b = await landBranch(f.deps, { branch: "hand/twice" });
      expect(a).toMatchObject({ ok: true, created: true });
      expect(b).toMatchObject({ ok: true, created: false });
      if (!a.ok || !b.ok) return;
      expect(b.id).toBe(a.id);
      // One review for the head, however often it is asked for.
      expect((await f.store.listRuns(a.id)).filter((x) => x.kind === "review")).toHaveLength(1);
      await f.step();
      await f.tickLand();
      await f.tickLand();
      const c = await landBranch(f.deps, { branch: "hand/twice" });
      expect(c).toMatchObject({ ok: true, created: false });
      const queue = await f.controller.unit("merge-queue");
      expect(await queue.entries(a.id)).toHaveLength(1);
      expect((await f.store.listStateChanges(a.id)).filter((x) => x.reason === LAND_REQUESTED)).toHaveLength(1);
      await f.step();
      expect(await f.store.getWorkItem(a.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    });

    it("finishes an item a run left half made (the placeholder change_ref)", async () => {
      const f = await factory(backend);
      f.branch("hand/half", "half.txt", "h\n");
      const deps = { ...f.deps, store: { ...f.store, createWorkItem: f.store.createWorkItem.bind(f.store), getWorkItemBySource: f.store.getWorkItemBySource.bind(f.store), transition: async () => { throw new Error("died"); } } as unknown as typeof f.store };
      await expect(landBranch(deps, { branch: "hand/half" })).rejects.toThrow("died");
      const again = await landBranch(f.deps, { branch: "hand/half" });
      expect(again).toMatchObject({ ok: true, created: false });
      if (!again.ok) return;
      expect(await f.store.getWorkItem(again.id)).toMatchObject({ change_ref: null, blocked_on: "none" });
      expect((await f.store.listRuns(again.id)).map((x) => x.kind)).toContain("review");
    });

    it("the capability answers the same request: 400 with no branch, 200 with the item", async () => {
      const f = await factory(backend);
      f.branch("hand/api", "api.txt", "a\n");
      const land = { deps: async () => f.deps, request: landBranch };
      expect(await landPost(land, {})).toMatchObject({ status: 400 });
      const ok = await landPost(land, { branch: "hand/api" });
      expect(ok).toMatchObject({ status: 200, value: { created: true } });
      expect(await landPost({ deps: async () => ({ refusal: "not the owner" }), request: landBranch }, { branch: "hand/api" })).toMatchObject({ status: 403 });
      expect(REGISTRY.capabilities.filter((c) => c.id === "land.branch")).toHaveLength(1);
    });

    it("the server's route lands through the wired deps (as `factory land` calls it), and is a 405 with none", async () => {
      const f = await factory(backend);
      f.branch("hand/route", "route.txt", "r\n");
      const w = new Withholder(cleanScanner);
      const wire = (ownerRefusal: string | null) => uiLand({
        store: f.store, sandbox: f.sandbox, repo: { path: f.repo, base_branch: "main" }, user: ME, request: landBranch,
        ownerRefusal: async () => ownerRefusal, project: async () => f.project.key,
      });
      const at = (land?: ReturnType<typeof uiLand>) => ({ store: f.store, clock: new FakeClock(), ...(land && { land }) }) as unknown as ServerDeps;
      expect(await registryWrite(REGISTRY, at(), "/api/v1/land", { branch: "hand/route" }, w)).toMatchObject({ status: 405 });
      expect(await registryWrite(REGISTRY, at(wire("not the owner")), "/api/v1/land", { branch: "hand/route" }, w)).toMatchObject({ status: 403 });
      const ok = await registryWrite(REGISTRY, at(wire(null)), "/api/v1/land", { branch: "hand/route", title: "Route" }, w);
      expect(ok).toMatchObject({ status: 200, value: { created: true } });
      const id = (ok.value as { work_item_id: string }).work_item_id;
      expect((await f.store.listStateChanges(id as never)).map((c) => c.reason)).toContain(LAND_REQUESTED);
    });
  });
}
