import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { tempDir } from "./temp-dir.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
export const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

/** A throwaway repo root with its own config, prompts and secret file. */
export function root(config: Record<string, unknown>): string {
  const dir = tempDir("sf-config-keys-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify(config));
  mkdirSync(join(dir, "secrets"));
  writeFileSync(join(dir, "secrets", ".env"), `GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=${"ab".repeat(32)}\n`);
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets", ".env"));
  return dir;
}

export async function loadError(config: Record<string, unknown>): Promise<Error> {
  const err = await loadConfig(root(config)).then(
    () => null,
    (e: Error) => e,
  );
  if (!err) throw new Error("loadConfig succeeded");
  return err;
}

export const SQLITE = { ...REAL, store: { type: "sqlite" } };
