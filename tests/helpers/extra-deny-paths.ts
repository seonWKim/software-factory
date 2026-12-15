import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { Glob, Grep, Read } from "../../src/worker/tools/index.js";
import { type ToolContext } from "../../src/shared/tools/types.js";
import { guardPolicy } from "../../src/shared/tools/policy.js";
import { buildHarnessSettings } from "../../src/impl/runner/claude-code-runner.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import { tempDir } from "./temp-dir.js";

// Shared setup of the `extra_deny_paths` tests (tests/extra-deny-paths*.test.ts).

export const REPO_ROOT = join(import.meta.dirname, "..", "..");
const { toolchain: _realToolchain, ...rest } = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
export const REAL = rest;
export const CANARY = "CANARY-e3b1-do-not-read";

/** A code root with the real config plus `extra`, a fake HOME, and `outside`: a folder next to the project. */
export function root(extra: Record<string, unknown> = {}): { dir: string; home: string; outside: string } {
  const dir = tempDir("sf-extra-deny-", { real: true });
  const home = tempDir("sf-extra-deny-home-", { real: true }); // apart from the repo, which an entry may not overlap
  vi.stubEnv("HOME", home);
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(home, ".config", "software-factory", ".env"));
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), "Do it.");
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs", ...extra }));
  const outside = tempDir("sf-extra-deny-outside-", { real: true });
  return { dir, home, outside };
}

/** Rewrites the root's config with `extra`. */
export function rewrite(dir: string, extra: Record<string, unknown>): void {
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs", ...extra }));
}

export const load = (dir: string) => loadConfig(dir, { platform: "linux" });

/** `outside/private/canary.txt`, a link to the folder and a link to the file elsewhere in `outside`. */
export function plantCanary(outside: string): { priv: string; file: string; dirLink: string; fileLink: string } {
  const priv = join(outside, "private");
  mkdirSync(priv, { recursive: true });
  const file = join(priv, "canary.txt");
  writeFileSync(file, `${CANARY}\n`);
  const dirLink = join(outside, "link");
  const fileLink = join(outside, "canary-link.txt");
  symlinkSync(priv, dirLink);
  symlinkSync(file, fileLink);
  return { priv, file, dirLink, fileLink };
}

/** Whether this host can apply a Seatbelt profile here (a nested sandbox cannot). */
export function seatbeltWorks(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Every channel that returned the canary's content with `deny_paths`: Read, Glob and Grep (through the folder,
 * a folder link and a file link), and Bash as the OS sandbox runs it: the harness's denyRead and Read rules, and
 * where this host can apply Seatbelt, a shell reading through a link and from a child process.
 */
export async function leaks(deny_paths: readonly string[], c: ReturnType<typeof plantCanary>, outside: string): Promise<string[]> {
  const ctx: ToolContext = {
    sandbox: new NoOpSandbox(outside),
    handle: { id: "sbx_canary", workdir: outside, base_sha: "" },
    policy: guardPolicy({ workdir: outside, deny_paths, writable_paths: [], env_allowlist: {} }),
  };
  const got: string[] = [];
  const has = (r: { ok: boolean; content?: string }, needle: string) => r.ok && (r.content ?? "").includes(needle);
  for (const p of [c.file, join(c.dirLink, "canary.txt"), c.fileLink]) if (has(await Read.run({ file_path: p }, ctx), CANARY)) got.push(`Read ${p}`);
  for (const p of [c.priv, c.dirLink]) if (has(await Glob.run({ pattern: "**/*.txt", path: p }, ctx), "canary.txt")) got.push(`Glob ${p}`);
  if (has(await Glob.run({ pattern: "**/canary*", path: outside }, ctx), "private/canary.txt")) got.push("Glob outside");
  for (const p of [c.priv, c.dirLink, outside]) if (has(await Grep.run({ pattern: "CANARY-e3b1", path: p }, ctx), "canary")) got.push(`Grep ${p}`);
  const s = buildHarnessSettings({ deny_paths, writable_paths: [] }, outside) as { permissions: { deny: string[] }; sandbox: { filesystem: { denyRead: string[] } } };
  if (!s.sandbox.filesystem.denyRead.includes(c.priv)) got.push("Bash: the OS sandbox's denyRead lacks the folder");
  if (!s.permissions.deny.includes(`Read(/${c.priv}/**)`)) got.push("native Read: no deny rule for the folder");
  if (seatbeltWorks()) {
    const profile = `(version 1)(allow default)${s.sandbox.filesystem.denyRead.map((d) => `(deny file-read* (subpath "${d}"))`).join("")}`;
    let out = "";
    try {
      out = execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `cat link/canary.txt canary-link.txt; /bin/sh -c 'cat private/canary.txt'`], { cwd: outside, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (err) {
      out = String((err as { stdout?: string }).stdout ?? "");
    }
    if (out.includes(CANARY)) got.push("Bash through a link or a child process");
  }
  return got;
}
