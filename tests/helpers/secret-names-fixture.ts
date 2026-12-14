import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { secretName } from "../../src/shared/secret-store.js";
import { tempDir } from "./temp-dir.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
export const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
export const n = secretName;

/** A throwaway repo root with its own config, prompts, state dir and secret file (mode 600). */
export function root(config: Record<string, unknown>, secrets: string): string {
  const dir = tempDir("sf-secret-names-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...config, state_dir: "state", worktrees_dir: "wt" }));
  const secretsDir = tempDir("sf-secret-names-cfg-");
  writeFileSync(join(secretsDir, ".env"), secrets, { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(secretsDir, ".env"));
  return dir;
}

export const sorted = (names: Iterable<string>) => [...names].sort();
