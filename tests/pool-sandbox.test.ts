import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEASES_DIR, pidAlive, readLease, reclaimLease, releaseLease, takeLease } from "../src/shared/folder-lease.js";
import { sandboxPoolConfig, sandboxPoolProblems } from "../src/impl/sandbox/pool-config.js";
import { POOL_DIR, PoolSandbox } from "../src/impl/sandbox/pool-sandbox.js";
import { depsKept, lockHash } from "../src/shared/kept-deps.js";
import { MERGE_QUEUE_LANE } from "../src/shared/sandbox.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
}

/** A factory repo with an origin, a package.json, a lock file and a .gitignore that ignores node_modules and dist. */
function repoWithOrigin() {
  const root = mkdtempSync(join(tmpdir(), "sf-pool-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "hi\n");
  writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "init");
  git(repo, "push", "--quiet", "origin", "main");
  return { root, repo, worktrees: join(root, "worktrees") };
}

/** Commits `files` on main in `repo` and pushes it. */
function commitOnMain(repo: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "change");
  git(repo, "push", "--quiet", "origin", "main");
}

/** What `npm ci` would leave: a node_modules with one package in it. */
function install(dir: string) {
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
}

const spec = (repo: string, branch: string | null = null) => ({ repo, branch, base_ref: "main" });
const laneSpec = (repo: string) => ({ ...spec(repo), lane: MERGE_QUEUE_LANE });
const laneDir = (worktrees: string) => join(worktrees, POOL_DIR, `lane-${MERGE_QUEUE_LANE}-0`);

describe("folder leases", () => {
  it("are exclusive: a second take fails, only the holder releases, and a second release does nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-lease-"));
    const path = join(dir, "slot-0.lease");
    expect(await takeLease(path, { id: "sbx_aaaaaaaa", pid: process.pid })).toBe(true);
    expect(await takeLease(path, { id: "sbx_bbbbbbbb", pid: process.pid })).toBe(false);
    expect(await releaseLease(path, "sbx_bbbbbbbb")).toBe(false);
    expect((await readLease(path))?.id).toBe("sbx_aaaaaaaa");
    expect(await releaseLease(path, "sbx_aaaaaaaa")).toBe(true);
    expect(await releaseLease(path, "sbx_aaaaaaaa")).toBe(false);
    expect(await takeLease(path, { id: "sbx_bbbbbbbb", pid: process.pid })).toBe(true);
  });

  it("are reclaimed only when the holder's process is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-lease-"));
    const path = join(dir, "slot-0.lease");
    await takeLease(path, { id: "sbx_aaaaaaaa", pid: 4242 });
    expect(await reclaimLease(path, () => true)).toBe(false);
    expect((await readLease(path))?.id).toBe("sbx_aaaaaaaa");
    expect(await reclaimLease(path, () => false)).toBe(true);
    expect(await readLease(path)).toBeNull();
    expect(pidAlive(process.pid)).toBe(true);
  });
});

describe("sandbox_pool config", () => {
  it("defaults to 10 slots and refuses a size below 1", () => {
    expect(sandboxPoolConfig({}).size).toBe(10);
    expect(sandboxPoolConfig({ sandbox_pool: { size: 2 } }).size).toBe(2);
    expect(sandboxPoolProblems({ sandbox_pool: { size: 0 } })).toEqual(["sandbox_pool.size must be an integer of 1 or more"]);
  });
});

describe("kept deps seam", () => {
  it("matches only a handle whose kept_deps is the lock file's hash", () => {
    const lock = '{"v":1}';
    expect(depsKept({ kept_deps: lockHash(lock) }, lock)).toBe(true);
    expect(depsKept({ kept_deps: lockHash(lock) }, '{"v":2}')).toBe(false);
    expect(depsKept({}, lock)).toBe(false);
  });
});

// Real git per test: above the global 5 s testTimeout so host load does not fail them.
describe("PoolSandbox", { timeout: 30_000 }, () => {
  it("leases a slot once: a second run gets the other slot, and a second destroy does nothing", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 2 });
    const a = await sbx.create(spec(repo, "factory/wi_1"));
    const b = await sbx.create(spec(repo));
    expect(a.workdir).toBe(join(worktrees, POOL_DIR, "slot-0"));
    expect(b.workdir).toBe(join(worktrees, POOL_DIR, "slot-1"));
    expect(git(a.workdir, "branch", "--show-current").trim()).toBe("factory/wi_1");
    expect(git(b.workdir, "rev-parse", "HEAD").trim()).toBe(b.base_sha);

    await sbx.destroy(a);
    expect(await readLease(join(worktrees, POOL_DIR, "slot-0.lease"))).toBeNull();
    const c = await sbx.create(spec(repo));
    expect(c.workdir).toBe(a.workdir);
    install(c.workdir);
    await sbx.destroy(a, { failed: true }); // a no longer holds the slot: this second destroy must not touch c's lease or files
    expect((await readLease(join(worktrees, POOL_DIR, "slot-0.lease")))?.id).toBe(c.id);
    expect(existsSync(join(c.workdir, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(await sbx.reattach(c.id)).toEqual({ id: c.id, workdir: c.workdir });
    expect(await sbx.reattach(a.id)).toBeNull();
  });

  it("falls back to a per-task folder when every slot is held by a live process, removed on destroy", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1, alive: () => true });
    const held = await sbx.create(spec(repo));
    const extra = await sbx.create(spec(repo));
    expect(extra.workdir).toBe(join(worktrees, extra.id));
    expect(existsSync(join(worktrees, LEASES_DIR, extra.id))).toBe(true);
    await sbx.destroy(extra);
    expect(existsSync(extra.workdir)).toBe(false);
    expect(existsSync(join(worktrees, LEASES_DIR, extra.id))).toBe(false);
    expect(existsSync(held.workdir)).toBe(true);
  });

  it("reclaims a slot whose holder's process is gone, and drops the node_modules it may have left broken", async () => {
    const { repo, worktrees } = repoWithOrigin();
    let alive = true;
    const crashed = new PoolSandbox(worktrees, { size: 1, pid: 4242, alive: () => alive });
    const h = await crashed.create(spec(repo));
    install(h.workdir); // the crashed run's install; its destroy never runs
    const sbx = new PoolSandbox(worktrees, { size: 1, alive: () => alive });
    expect((await sbx.create(spec(repo))).workdir).not.toBe(h.workdir); // holder alive: per-task folder
    alive = false;
    const next = await sbx.create(spec(repo));
    expect(next.workdir).toBe(h.workdir);
    expect(existsSync(join(next.workdir, "node_modules"))).toBe(false);
    expect(next.kept_deps).toBeUndefined();
  });

  it("resets a slot to the next run's commit: untracked files and build output go, node_modules stays while the lock file is unchanged", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1 });
    const first = await sbx.create(spec(repo, "factory/wi_1"));
    install(first.workdir);
    writeFileSync(join(first.workdir, "stray.txt"), "left by the run\n");
    mkdirSync(join(first.workdir, "dist"));
    writeFileSync(join(first.workdir, "dist", "out.js"), "built\n");
    writeFileSync(join(first.workdir, "README.md"), "edited, not committed\n");
    const nmBefore = statSync(join(first.workdir, "node_modules", "pkg", "index.js")).ino;
    await sbx.destroy(first, { failed: false });

    commitOnMain(repo, { "README.md": "new on main\n" });
    const second = await sbx.create(spec(repo));
    expect(second.workdir).toBe(first.workdir);
    expect(git(second.workdir, "rev-parse", "HEAD").trim()).toBe(git(repo, "rev-parse", "origin/main").trim());
    expect(readFileSync(join(second.workdir, "README.md"), "utf8")).toBe("new on main\n");
    expect(existsSync(join(second.workdir, "stray.txt"))).toBe(false);
    expect(existsSync(join(second.workdir, "dist"))).toBe(false);
    expect(git(second.workdir, "status", "--porcelain").trim()).toBe("");
    // The same node_modules files, not a new install, and the handle says so.
    expect(statSync(join(second.workdir, "node_modules", "pkg", "index.js")).ino).toBe(nmBefore);
    expect(second.kept_deps).toBe(lockHash(readFileSync(join(second.workdir, "package-lock.json"), "utf8")));
  });

  it("drops node_modules when the lock file changed on the base, the run failed, or the run changed package.json", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1 });
    const nm = (h: { workdir: string }) => existsSync(join(h.workdir, "node_modules"));

    let h = await sbx.create(spec(repo));
    install(h.workdir);
    await sbx.destroy(h);
    commitOnMain(repo, { "package-lock.json": '{"lockfileVersion":3,"v":2}\n' });
    h = await sbx.create(spec(repo));
    expect(nm(h)).toBe(false); // the base's lock file changed
    expect(h.kept_deps).toBeUndefined();

    install(h.workdir);
    await sbx.destroy(h, { failed: true });
    h = await sbx.create(spec(repo));
    expect(nm(h)).toBe(false); // the run failed

    install(h.workdir);
    writeFileSync(join(h.workdir, "package.json"), '{"name":"x","dependencies":{"y":"1"}}\n');
    await sbx.destroy(h);
    h = await sbx.create(spec(repo));
    expect(nm(h)).toBe(false); // the run changed package.json

    install(h.workdir);
    await sbx.destroy(h);
    h = await sbx.create(spec(repo));
    expect(nm(h)).toBe(true); // nothing changed: kept
  });

  it("scrubs what an agent wrote into the slot's git folder: config keys, hooks, branches and the base rerun's worktree", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1 });
    const h = await sbx.create(spec(repo, "factory/wi_1"));
    git(h.workdir, "config", "core.fsmonitor", "touch /tmp/should-not-run");
    git(h.workdir, "branch", "agent-branch");
    mkdirSync(join(h.workdir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(h.workdir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    git(h.workdir, "worktree", "add", "--quiet", "--detach", ".factory-base", "HEAD");
    await sbx.destroy(h);

    const next = await sbx.create(spec(repo));
    expect(() => git(next.workdir, "config", "--get", "core.fsmonitor")).toThrow();
    expect(git(next.workdir, "config", "--get", "core.hooksPath").trim()).toBe(join(worktrees, ".empty-hooks"));
    expect(git(next.workdir, "branch", "--list")).not.toContain("agent-branch");
    expect(existsSync(join(next.workdir, ".git", "hooks"))).toBe(false);
    expect(existsSync(join(next.workdir, ".factory-base"))).toBe(false);
    expect(git(next.workdir, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("makes a slot again from nothing when its git folder is gone", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1 });
    const h = await sbx.create(spec(repo));
    execFileSync("rm", ["-rf", join(h.workdir, ".git")]);
    await sbx.destroy(h);
    const next = await sbx.create(spec(repo));
    expect(next.workdir).toBe(h.workdir);
    expect(git(next.workdir, "rev-parse", "HEAD").trim()).toBe(next.base_sha);
  });

  it("never leases a lane's slot to a run that names no lane: with every general slot held it gets a per-task folder", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1, lanes: { [MERGE_QUEUE_LANE]: 1 }, alive: () => true });
    const general = await sbx.create(spec(repo));
    expect(general.workdir).toBe(join(worktrees, POOL_DIR, "slot-0"));
    const other = await sbx.create(spec(repo, "factory/wi_2"));
    expect(other.workdir).toBe(join(worktrees, other.id)); // not the free lane slot
    expect(existsSync(laneDir(worktrees))).toBe(false);
    const check = await sbx.create(laneSpec(repo));
    expect(check.workdir).toBe(laneDir(worktrees));
    expect(await sbx.reattach(check.id)).toEqual({ id: check.id, workdir: check.workdir });
    await sbx.destroy(check);
    expect(await readLease(`${laneDir(worktrees)}.lease`)).toBeNull();
    expect(existsSync(check.workdir)).toBe(true); // the lane's folder stays for the next check
  });

  it("two workers racing for the lane's one slot: exactly one gets it, the other a general slot", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const lanes = { [MERGE_QUEUE_LANE]: 1 };
    const a = new PoolSandbox(worktrees, { size: 1, lanes, pid: 1001, alive: () => true });
    const b = new PoolSandbox(worktrees, { size: 1, lanes, pid: 1002, alive: () => true });
    const got = await Promise.all([a.create(laneSpec(repo)), b.create(laneSpec(repo))]);
    expect(got.map((h) => h.workdir).sort()).toEqual([laneDir(worktrees), join(worktrees, POOL_DIR, "slot-0")]);
    const holder = got.find((h) => h.workdir === laneDir(worktrees))!;
    expect((await readLease(`${laneDir(worktrees)}.lease`))?.id).toBe(holder.id);
  });

  it("keeps the lane's node_modules across checks; a run that changed the lock file keeps it only when its install passed on it", async () => {
    const { repo, worktrees } = repoWithOrigin();
    const sbx = new PoolSandbox(worktrees, { size: 1, lanes: { [MERGE_QUEUE_LANE]: 1 } });
    const v2 = '{"lockfileVersion":3,"v":2}\n';

    let h = await sbx.create(laneSpec(repo));
    install(h.workdir);
    await sbx.destroy(h, { failed: false, deps_installed: true });
    h = await sbx.create(laneSpec(repo));
    expect(h.kept_deps).toBe(lockHash('{"lockfileVersion":3,"v":1}\n')); // unchanged lock: kept, no install

    // A check merged a branch that changes the lock file and installed on it: stamped with the new lock.
    writeFileSync(join(h.workdir, "package-lock.json"), v2);
    await sbx.destroy(h, { failed: false, deps_installed: true });
    commitOnMain(repo, { "package-lock.json": v2 });
    h = await sbx.create(laneSpec(repo));
    expect(h.kept_deps).toBe(lockHash(v2));

    // The same change without a passed install on it: dropped.
    writeFileSync(join(h.workdir, "package-lock.json"), '{"lockfileVersion":3,"v":3}\n');
    await sbx.destroy(h, { failed: false });
    h = await sbx.create(laneSpec(repo));
    expect(h.kept_deps).toBeUndefined();
    expect(existsSync(join(h.workdir, "node_modules"))).toBe(false);
  });
});
