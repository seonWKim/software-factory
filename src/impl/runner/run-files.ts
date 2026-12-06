// What the claude-code runner keeps per run on this host (design 08-cleanup, agent homes): the run's home
// `<homes>/<run id>` and its gate hook folder `<claude config>/gate-hooks/<run id>`. The worker removes them when
// the run reaches a final state and sweeps those of finished runs (src/worker/run-files.ts); this file only lists
// and removes. Never the run folder (the sandbox's) or the shared config dir.

import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunFiles } from "../../shared/agent-runner.js";
import { GATE_HOOKS_DIR } from "./gate-hooks.js";

export interface RunFileDirs {
  homesDir: string;
  claudeConfigDir: string;
}

/** A run id that is one plain path segment: no separator, no dot, so never `..` or a hidden folder. */
const RUN_ID = /^[A-Za-z0-9_-]+$/;

const parents = (d: RunFileDirs): string[] => [d.homesDir, join(d.claudeConfigDir, GATE_HOOKS_DIR)];

/** Every run with a home or a hook folder here, with the latest change time of those folders themselves (ms). */
export async function listRunFiles(d: RunFileDirs): Promise<RunFiles[]> {
  const latest = new Map<string, number>();
  for (const parent of parents(d)) {
    for (const e of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || !RUN_ID.test(e.name)) continue;
      const s = await lstat(join(parent, e.name)).catch(() => null);
      if (s) latest.set(e.name, Math.max(latest.get(e.name) ?? 0, s.mtimeMs));
    }
  }
  return [...latest].map(([run_id, changed_ms]) => ({ run_id, changed_ms }));
}

/** Removes the run's home and hook folder. Idempotent; a run id that is not one plain segment removes nothing. */
export async function removeRunFiles(d: RunFileDirs, run_id: string): Promise<void> {
  if (!RUN_ID.test(run_id)) return;
  for (const parent of parents(d)) await rm(join(parent, run_id), { recursive: true, force: true });
}
