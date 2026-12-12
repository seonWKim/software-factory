import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { BaseBehindOrigin } from "../src/shared/sandbox.js";
import { tempDir } from "./helpers/temp-dir.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
}

function commit(repo: string, name: string) {
  writeFileSync(join(repo, name), `${name}\n`);
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", name);
}

/** A repo whose origin is a bare repo; main has two commits, both pushed. */
function setup(withOrigin = true) {
  const root = tempDir("sf-base-origin-");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  git(root, "init", "--quiet", "-b", "main", repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  commit(repo, "a");
  commit(repo, "b");
  if (withOrigin) {
    git(root, "init", "--quiet", "--bare", "-b", "main", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "--quiet", "origin", "main");
  }
  return { root, repo, wt: join(root, "wt") };
}

const spec = (repo: string) => ({ repo, branch: "factory/x", base_ref: "main" });

describe("local base against origin", () => {
  it("refuses a local main behind origin/main and cuts no run folder", async () => {
    const r = setup();
    git(r.repo, "update-ref", "refs/heads/main", "HEAD~1");
    const sandbox = new NoOpSandbox(r.wt, undefined, undefined, { local: true });
    await expect(sandbox.create(spec(r.repo))).rejects.toBeInstanceOf(BaseBehindOrigin);
    const folders = (() => { try { return readdirSync(r.wt).filter((n) => n !== "empty-hooks" && !n.startsWith(".")); } catch { return []; } })();
    expect(folders.some((n) => n.startsWith("run") || n.includes("-"))).toBe(false);
  });

  it("creates the run when local main is ahead of origin/main", async () => {
    const r = setup();
    commit(r.repo, "c");
    const sandbox = new NoOpSandbox(r.wt, undefined, undefined, { local: true });
    const h = await sandbox.create(spec(r.repo));
    expect(h.base_sha).toBe(git(r.repo, "rev-parse", "main"));
  });

  it("creates the run when local main diverged from origin/main (a base reconcile's start)", async () => {
    const r = setup();
    git(r.repo, "reset", "--quiet", "--hard", "HEAD~1");
    commit(r.repo, "local-only");
    const sandbox = new NoOpSandbox(r.wt, undefined, undefined, { local: true });
    const h = await sandbox.create(spec(r.repo));
    expect(h.base_sha).toBe(git(r.repo, "rev-parse", "main"));
  });

  it("creates the run when the repo has no origin remote", async () => {
    const r = setup(false);
    const sandbox = new NoOpSandbox(r.wt, undefined, undefined, { local: true });
    const h = await sandbox.create(spec(r.repo));
    expect(h.base_sha).toBe(git(r.repo, "rev-parse", "main"));
  });

  it("creates the run when origin has no tracking ref for the base", async () => {
    const r = setup();
    git(r.repo, "update-ref", "-d", "refs/remotes/origin/main");
    const sandbox = new NoOpSandbox(r.wt, undefined, undefined, { local: true });
    await expect(sandbox.create(spec(r.repo))).resolves.toBeTruthy();
  });
});
