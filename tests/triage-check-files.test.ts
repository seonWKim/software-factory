import { describe, expect, it } from "vitest";
import type { RunFailure } from "../src/worker/support.js";
import { clean, run } from "./helpers/triage-run.js";

// Done-check test files exist on the base or are marked new (design 04-triage, 2026-11-24): a missing, unmarked one, or
// a marked one allowed_paths does not cover, is sent back once in the same step; a second such answer fails the run.
describe("triage re-prompt on a done-check test file the base lacks", () => {
  const BASE = ["tests/scope-gate.test.ts", "tests/data-table-docs.test.ts"];
  const LINE = clean.done_criteria[0]!;
  const naming = (test_file: string, o: Record<string, unknown> = {}) => ({ ...clean, done_checks: [{ line: LINE, test_file, ...o }] });

  it("sends a missing, unmarked file back once with its name, even with a close existing file, and keeps the fixed answer", async () => {
    const fixed = naming("tests/table-docs.test.ts", { new: true });
    const { result, calls, steps } = await run([naming("tests/table-docs.test.ts"), { ...fixed, allowed_paths: [...clean.allowed_paths, "tests/table-docs.test.ts"] }], BASE);
    const out = (await result) as { spec: { done_checks: unknown[]; decision_items?: unknown[] } };
    expect(calls).toHaveLength(2);
    expect(steps).toEqual(["run-agent"]);
    expect(calls[1]!.step).toBe("check-files-retry");
    expect(calls[1]!.prompt.startsWith(calls[0]!.prompt)).toBe(true);
    expect(calls[1]!.prompt).toContain("not marked new: true: tests/table-docs.test.ts");
    expect(out.spec.done_checks).toEqual([{ line: LINE, test_file: "tests/table-docs.test.ts", new: true }]);
    expect(out.spec.decision_items ?? []).toEqual([]);
  });

  it("fails as invalid_output naming the files when the second answer still names one, with no third call", async () => {
    const { result, calls } = await run([naming("tests/zzz.test.ts"), naming("tests/zzz.test.ts"), clean], BASE);
    const err = await result.then(() => null, (e: unknown) => e);
    expect((err as RunFailure).code).toBe("invalid_output");
    expect((err as RunFailure).message).toContain("tests/zzz.test.ts");
    expect(calls).toHaveLength(2);
  });

  it("accepts a marked file allowed_paths covers with no re-ask; sends an uncovered one back with its name", async () => {
    const covered = { ...naming("tests/new/a.test.ts", { new: true }), allowed_paths: [...clean.allowed_paths, "tests/new/"] };
    const ok = await run([covered], BASE);
    expect(((await ok.result) as { spec: { done_checks: unknown[] } }).spec.done_checks).toEqual([{ line: LINE, test_file: "tests/new/a.test.ts", new: true }]);
    expect(ok.calls).toHaveLength(1);

    const uncovered = await run([naming("tests/new/a.test.ts", { new: true }), covered], BASE);
    await uncovered.result;
    expect(uncovered.calls).toHaveLength(2);
    expect(uncovered.calls[1]!.prompt).toContain("allowed_paths does not cover them: tests/new/a.test.ts");
  });

  it("checks nothing when the base lists no tests/ file (a fixture run folder, a repo with no tests yet)", async () => {
    const { result, calls } = await run([naming("tests/first.test.ts")], []);
    expect(((await result) as { spec: { done_checks: unknown[] } }).spec.done_checks).toEqual([{ line: LINE, test_file: "tests/first.test.ts" }]);
    expect(calls).toHaveLength(1);
  });

  it("makes one call and keeps the spec as it is when every done-check file exists", async () => {
    const { result, calls } = await run([clean], BASE);
    const out = (await result) as { spec: Record<string, unknown> };
    expect(calls).toHaveLength(1);
    expect(out.spec.done_checks).toEqual(clean.done_checks);
    expect(out.spec.done_criteria).toEqual(clean.done_criteria);
  });
});
