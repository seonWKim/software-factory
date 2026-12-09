import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "../src/shared/agent-runner.js";
import { parseTriage } from "../src/shared/outputs.js";
import { quotedStrings } from "../src/worker/triage-pins.js";
import type { Run, WorkItem } from "../src/shared/types.js";
import type { Worker } from "../src/worker/runner.js";
import type { RunCall } from "../src/worker/run-kind.js";
import triage from "../src/worker/runs/triage/triage.run.js";
import { baseCheckout, gitIn, WI_1EBDCEDE_BASE, WI_1EBDCEDE_SPEC } from "./helpers/triage-pins-fixture.js";

/** The triage run with an agent answering `output` and git on `repo`, as the worker runs it. */
async function runTriage(repo: string, output: unknown): Promise<Record<string, unknown>> {
  const run = gitIn(repo);
  const w = {
    d: { store: { listStateChanges: async () => [] } },
    gitRaw: async (_h: unknown, args: string[]) => run(args),
    withIndex: async (prompt: string) => prompt,
    agent: async () => ({ output, transcript: "t" }) as AgentRunResult,
  } as unknown as Worker;
  const item = { id: "wi_1", source: { link: "https://example.test/1" }, problem: "p", revision_count: 0, allowed_paths: [] } as unknown as WorkItem;
  const call = {
    run: { id: "run_1" } as Run, item, signal: new AbortController().signal, model: "cheap", handle: {},
    step: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunCall;
  return ((await triage.execute(w, call)) as { spec: Record<string, unknown> }).spec;
}

describe("triage's replay of wi_1ebdcede's spec", () => {
  it("lists tests/api-feature-map.test.ts and tests/command-table-registry.test.ts in allowed_paths and files_to_change", async () => {
    const spec = await runTriage(baseCheckout(WI_1EBDCEDE_BASE), WI_1EBDCEDE_SPEC);
    for (const file of ["tests/api-feature-map.test.ts", "tests/command-table-registry.test.ts"]) {
      expect(spec.allowed_paths).toContain(file);
      expect(spec.files_to_change).toContain(file);
      expect(spec.pinned_tests).toContain(file);
    }
    expect(spec.pinned_tests).not.toContain("tests/api-registry.test.ts");
    expect(spec.pinned_tests).not.toContain("tests/unrelated.test.ts");
    // The stored answer reads again as a spec (parseTriage keeps pinned_tests, each in files_to_change).
    expect(parseTriage(spec)).toMatchObject({ ok: true });
  });

  it("the text rule alone finds neither: the spec quotes its code in backticks, so it has no double-quoted string to search", () => {
    expect(quotedStrings(WI_1EBDCEDE_SPEC)).toEqual([]);
  });
});
