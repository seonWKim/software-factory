import type { AgentRunResult } from "../../src/shared/agent-runner.js";
import type { Run, WorkItem } from "../../src/shared/types.js";
import type { Worker } from "../../src/worker/runner.js";
import type { RunCall } from "../../src/worker/run-kind.js";
import triage from "../../src/worker/runs/triage/triage.run.js";
import { triageSpec } from "./fakes/config.js";

// Shared setup for the triage re-prompt tests (triage-markup, triage-check-files, triage-done-checks-reprompt).
export const STRAY = `The runner fails.</problem>\n<${"parameter"} name="decisions">[]`;
export const clean = { ...triageSpec, decisions: [] };
export const stray = { ...clean, problem: STRAY };

/**
 * A fake worker whose agent returns the scripted outputs in order and records each prompt and step name; with `tests`,
 * its run folder's git lists them as the base's tests/ files (else git cannot list them and nothing is checked).
 */
export function fakeWorker(outputs: unknown[], tests?: string[]) {
  const calls: { prompt: string; step: string | undefined }[] = [];
  const w = {
    d: { store: { listStateChanges: async () => [] } },
    ...(tests ? { gitRaw: async () => ({ exit_code: 0, stdout: tests.map((f) => `${f}\0`).join(""), stderr: "" }) } : {}),
    withIndex: async (prompt: string) => prompt,
    agent: async (_r: Run, _i: WorkItem, _h: unknown, _s: AbortSignal, role: { prompt: string }, step?: string) => {
      calls.push({ prompt: role.prompt, step });
      return { output: outputs[calls.length - 1], transcript: `transcript ${calls.length}` } as AgentRunResult;
    },
  } as unknown as Worker;
  return { w, calls };
}

export async function run(outputs: unknown[], tests?: string[]) {
  const { w, calls } = fakeWorker(outputs, tests);
  const item = { id: "wi_1", source: { link: "https://example.test/1" }, problem: "Fix the runner.", revision_count: 0, allowed_paths: [] } as unknown as WorkItem;
  const steps: string[] = [];
  const call = {
    run: { id: "run_1" } as Run,
    item,
    signal: new AbortController().signal,
    model: "cheap",
    handle: {},
    step: async (id: string, fn: () => Promise<unknown>) => { steps.push(id); return fn(); },
  } as unknown as RunCall;
  const result = triage.execute(w, call);
  return { result, calls, steps };
}
