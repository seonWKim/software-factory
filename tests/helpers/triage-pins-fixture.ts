import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { type PinGit, pinTests } from "../../src/worker/triage-pins.js";
import { GIT_ENV, git } from "./git-fixture.js";
import { triageSpec } from "./fakes/config.js";

// Shared by the triage pin-rule test files (triage-pins-import-graph, -list-rule, -replay). Importing this file removes
// each checkout a test made once that test ends.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A git checkout whose index holds `files` (triage reads the index: `git grep --cached`, `git show :path`). */
export function baseCheckout(files: Record<string, string>): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "sf-pins-")));
  dirs.push(repo);
  git(repo, "init", "--quiet", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  return repo;
}

/** Real git in `repo`, as `Worker.gitRaw` runs it in the triage run folder. */
export const gitIn = (repo: string): PinGit => async (args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: GIT_ENV });
  return { exit_code: r.status ?? 128, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** The pinned tests of an answer changing `files_to_change`, on a base holding `files`. */
export async function pinned(files: Record<string, string>, files_to_change: string[]): Promise<unknown> {
  const out = (await pinTests({ ...triageSpec, files_to_change }, gitIn(baseCheckout(files)))) as { pinned_tests?: unknown };
  return out.pinned_tests;
}
