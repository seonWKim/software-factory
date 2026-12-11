// Run folders sit outside the owner's checkout (design 05-sandbox.md): Node looks for a package in every parent
// folder's node_modules, so a run folder under the checkout could resolve a package missing from its own
// node_modules from the owner's. Outside the checkout it cannot.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/load-config.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

afterEach(() => vi.unstubAllEnvs());

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** A checkout whose node_modules holds `pkg`, in its own parent folder (where a sibling run folder can sit). */
function checkoutWithPkg(): string {
  const dir = join(temp("sf-parent-"), "checkout");
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "pkg", "package.json"), JSON.stringify({ name: "pkg", main: "index.js" }));
  writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 'from the checkout';");
  return dir;
}

/** A run folder with its own (empty) node_modules; `require` as code inside it would. */
function runFolder(dir: string): NodeJS.Require {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  return createRequire(join(dir, "index.js"));
}

const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

describe("run folder module resolution", () => {
  it("a package missing from a run folder outside the checkout is not resolved from the checkout's node_modules", () => {
    const checkout = checkoutWithPkg();
    const req = runFolder(join(dirname(checkout), "checkout-worktrees", "runs", "sbx_1"));
    expect(() => req.resolve("pkg")).toThrow(/Cannot find module 'pkg'/);
  });

  it("the same run folder under the checkout would resolve it: the leak the move closes", () => {
    const checkout = checkoutWithPkg();
    const req = runFolder(join(checkout, ".worktrees", "sbx_1"));
    expect(req("pkg")).toBe("from the checkout");
  });

  it("this repo's worktrees_dir resolves to a folder outside repo.path", async () => {
    const home = temp("sf-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(temp("sf-nosecrets-"), ".env"));
    const main = temp("sf-main-");
    mkdirSync(join(main, "prompts"), { recursive: true });
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(main, "prompts", `${p}.md`), p);
    writeFileSync(join(main, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" } }));
    const loaded = await loadConfig(main);
    expect(inside(loaded.worktreesDir, loaded.config.repo.path)).toBe(false);
    expect(inside(loaded.worktreesDir, home)).toBe(true);
  });
});
