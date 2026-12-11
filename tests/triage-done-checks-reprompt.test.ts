import { describe, expect, it } from "vitest";
import type { RunFailure } from "../src/worker/support.js";
import { clean, run } from "./helpers/triage-run.js";

// A done_checks refusal gets the one re-prompt (design 04-triage, 2026-12-05): 10 of 11 triage invalid_output runs on
// 2026-12-04 failed at once on a split or reworded line, a `<stamp>` test file or an empty list.
describe("triage re-prompt on a done_checks refusal", () => {
  const LINE = clean.done_criteria[0]!;
  const cases: [string, unknown, string][] = [
    ["a `<stamp>` test file", [{ line: LINE, test_file: "tests/<stamp>-state-flow-steps.test.ts", new: true }], "has no name yet"],
    ["a reworded line", [{ line: "Something else entirely happens now.", command: "npm test" }], "as written, in the same order"],
    ["an empty list", [], "neither a check nor a manual reason"],
  ];
  for (const [name, done_checks, error] of cases) {
    it(`sends ${name} back once with the error and keeps the fixed answer`, async () => {
      const { result, calls, steps } = await run([{ ...clean, done_checks }, clean]);
      const out = (await result) as { spec: { done_checks: unknown[] } };
      expect(out.spec.done_checks).toEqual(clean.done_checks);
      expect(calls).toHaveLength(2);
      expect(steps).toEqual(["run-agent"]);
      expect(calls[1]!.step).toBe("done-checks-retry");
      expect(calls[1]!.prompt.startsWith(calls[0]!.prompt)).toBe(true);
      expect(calls[1]!.prompt).toContain(error);
    });
  }

  it("fails as invalid_output with the second error when the re-prompt is refused too, with no third call", async () => {
    const stamped = { ...clean, done_checks: [{ line: LINE, test_file: "tests/<stamp>-x-y.test.ts", new: true }] };
    const { result, calls } = await run([stamped, stamped, clean]);
    const err = await result.then(() => null, (e: unknown) => e);
    expect((err as RunFailure).code).toBe("invalid_output");
    expect((err as RunFailure).message).toContain("has no name yet");
    expect(calls).toHaveLength(2);
  });
});
