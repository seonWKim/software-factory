// worktrees_dir may start with `~`, the owner's HOME, so run folders can sit outside the checkout (design 05-sandbox.md).

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/load-config.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

afterEach(() => vi.unstubAllEnvs());

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

function load(worktrees_dir: string, home: string) {
  vi.stubEnv("HOME", home);
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(temp("sf-nosecrets-"), ".env"));
  const main = temp("sf-main-");
  mkdirSync(join(main, "prompts"), { recursive: true });
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(main, "prompts", `${p}.md`), p);
  writeFileSync(join(main, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, worktrees_dir }));
  return { main, loaded: loadConfig(main) };
}

describe("worktrees_dir and HOME", () => {
  it("a leading ~/ is the owner's HOME", async () => {
    const home = temp("sf-home-");
    const { loaded } = load("~/.worktrees/project/runs", home);
    expect((await loaded).worktreesDir).toBe(join(home, ".worktrees", "project", "runs"));
  });

  it("a relative path still resolves from the config folder", async () => {
    const { main, loaded } = load(".worktrees", temp("sf-home-"));
    expect((await loaded).worktreesDir).toBe(join(main, ".worktrees"));
  });
});
