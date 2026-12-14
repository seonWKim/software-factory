// The `sandbox_pool` block of factory.config.json (design 05-sandbox.md, Sandbox pool): read by the `pool` sandbox
// plugin only. config-keys.ts checks it at load, so a typo or a bad size fails then, naming the key.

import { isRecord } from "../../shared/is-record.js";

export interface SandboxPoolConfig {
  /** Slots at most. A run that finds every slot leased gets a per-task folder. */
  size: number;
}

const DEFAULTS: SandboxPoolConfig = { size: 10 };
export const SANDBOX_POOL_KEYS = ["size"] as const satisfies readonly (keyof SandboxPoolConfig)[];

/** Each problem of the file's `sandbox_pool` block, naming its key; [] when it is absent or well formed. */
export function sandboxPoolProblems(raw: unknown): string[] {
  const block = isRecord(raw) ? raw.sandbox_pool : undefined;
  if (block === undefined) return [];
  if (!isRecord(block)) return ["sandbox_pool must be an object"];
  const size = block.size;
  if (size !== undefined && (typeof size !== "number" || !Number.isInteger(size) || size < 1)) return ["sandbox_pool.size must be an integer of 1 or more"];
  return [];
}

/** The file's `sandbox_pool` block with each absent key at its default; throws on a problem sandboxPoolProblems names. */
export function sandboxPoolConfig(file: unknown): SandboxPoolConfig {
  const problems = sandboxPoolProblems(file);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const block = (isRecord(file) && isRecord(file.sandbox_pool) ? file.sandbox_pool : {}) as Partial<SandboxPoolConfig>;
  return { size: block.size ?? DEFAULTS.size };
}
