import type { Run, RunKind } from "../shared/types.js";

/**
 * What one worker offers, as plain values from the caller (design 05-restarts, capability strings). `kinds` is the
 * result of `claimableKinds`, which already drops agent kinds when there is no model credential.
 */
export interface WorkerCapabilities {
  kinds: readonly RunKind[];
  sandbox: string;
  models: readonly string[];
  tools: readonly string[];
}

/** A worker's capability strings in the bus's `key=value` form: `kind=`, `sandbox=`, `model=`, `tool=`. */
export function capabilitiesOf(c: WorkerCapabilities): string[] {
  return [
    ...c.kinds.map((k) => `kind=${k}`),
    `sandbox=${c.sandbox}`,
    ...c.models.map((m) => `model=${m}`),
    ...c.tools.map((t) => `tool=${t}`),
  ];
}

/** What a queued run requires: for now only its kind. */
export function requiresOf(run: Pick<Run, "kind">): string[] {
  return [`kind=${run.kind}`];
}

/** The bus's rule (src/bus/index.ts): every required string is among the capabilities. */
export function meets(requires: readonly string[], capabilities: readonly string[]): boolean {
  const have = new Set(capabilities);
  return requires.every((r) => have.has(r));
}
