// scripts/move-run-folders.mjs (design 05-sandbox.md): moves existing run folders to the current worktrees_dir.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "move-run-folders.mjs");
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const git = (cwd: string, args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

/** A checkout with run folders under `.worktrees/`, each a clone whose hooksPath names the empty hooks folder beside it. */
function checkout(ids: string[]): string {
  const dir = temp("sf-checkout-");
  const old = join(dir, ".worktrees");
  mkdirSync(join(old, ".empty-hooks"), { recursive: true });
  for (const id of ids) {
    expect(git(old, ["init", "--quiet", "--template=", join(old, id)]).status).toBe(0);
    git(join(old, id), ["config", "core.hooksPath", join(old, ".empty-hooks")]);
    writeFileSync(join(old, id, "work.txt"), id);
  }
  mkdirSync(join(old, "not-a-run"));
  return dir;
}

const run = (cwd: string, args: string[], home = temp("sf-home-")) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", env: { ...process.env, HOME: home } });

describe("move-run-folders", () => {
  it("moves every run folder to worktrees_dir under HOME and points its hooksPath at the new folder", () => {
    const dir = checkout(["sbx_0000000a", "sbx_0000000b"]);
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ worktrees_dir: "~/.worktrees/project/runs" }));
    const home = temp("sf-home-");
    const r = run(dir, [], home);
    expect(r.status).toBe(0);
    const to = join(home, ".worktrees", "project", "runs");
    for (const id of ["sbx_0000000a", "sbx_0000000b"]) {
      expect(existsSync(join(dir, ".worktrees", id))).toBe(false);
      expect(readFileSync(join(to, id, "work.txt"), "utf8")).toBe(id);
      expect(git(join(to, id), ["config", "core.hooksPath"]).stdout.trim()).toBe(join(to, ".empty-hooks"));
    }
    expect(existsSync(join(dir, ".worktrees", "not-a-run"))).toBe(true);
  });

  it("a dry run moves nothing", () => {
    const dir = checkout(["sbx_0000000a"]);
    const to = temp("sf-to-");
    const r = run(dir, [".worktrees", to, "--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("would move sbx_0000000a");
    expect(existsSync(join(dir, ".worktrees", "sbx_0000000a"))).toBe(true);
    expect(existsSync(join(to, "sbx_0000000a"))).toBe(false);
  });

  it("a run folder whose name is taken at the target stays, and the script exits non-zero", () => {
    const dir = checkout(["sbx_0000000a"]);
    const to = temp("sf-to-");
    mkdirSync(join(to, "sbx_0000000a"));
    const r = run(dir, [".worktrees", to]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("skip sbx_0000000a");
    expect(existsSync(join(dir, ".worktrees", "sbx_0000000a", "work.txt"))).toBe(true);
  });
});
