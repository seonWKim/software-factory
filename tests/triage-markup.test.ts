import { describe, expect, it } from "vitest";
import { RunFailure } from "../src/worker/support.js";
import { clean, run, stray } from "./helpers/triage-run.js";

// Issue #488: a tool-call markup refusal gets one re-prompt in the same step.
describe("triage re-prompt on tool-call markup (issue #488)", () => {
  it("calls the agent once more with the exact error, and succeeds on a clean answer", async () => {
    const { result, calls, steps } = await run([stray, clean]);
    const out = (await result) as { spec: { problem: string } };
    expect(out.spec.problem).toBe(clean.problem);
    expect(calls).toHaveLength(2);
    expect(steps).toEqual(["run-agent"]);
    expect(calls[1]!.prompt.startsWith(calls[0]!.prompt)).toBe(true);
    expect(calls[1]!.prompt).toContain("problem: tool-call markup outside code");
    expect(calls[1]!.prompt).toContain("Answer with the JSON only.");
    expect(calls[1]!.step).toBe("markup-retry");
  });

  it("fails as invalid_output with the second error after a second refusal, with no third call", async () => {
    const { result, calls } = await run([stray, { ...clean, tier_reason: "</function_calls>" }, clean]);
    const err = await result.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunFailure);
    expect((err as RunFailure).code).toBe("invalid_output");
    expect((err as RunFailure).message).toContain("tier_reason: tool-call markup outside code");
    expect(calls).toHaveLength(2);
  });

  it("makes exactly one call when the first answer parses, with the same output", async () => {
    const { result, calls } = await run([clean]);
    const out = (await result) as { spec: Record<string, unknown> };
    expect(calls).toHaveLength(1);
    expect(calls[0]!.step).toBeUndefined();
    expect(out.spec.problem).toBe(clean.problem);
    expect(out.spec.allowed_paths).toEqual(clean.allowed_paths);
  });

  it("does not re-prompt another invalid output", async () => {
    const { result, calls } = await run([{ not: "a spec" }, clean]);
    const err = await result.then(() => null, (e: unknown) => e);
    expect((err as RunFailure).code).toBe("invalid_output");
    expect((err as RunFailure).message).not.toContain("tool-call markup");
    expect(calls).toHaveLength(1);
  });
});

// A field leaked as a parameter tag inside the one before it is moved back before any check (design 04-triage,
// 2026-12-05): three runs spent their one re-prompt on it, then failed on another refusal or the same leak.
describe("triage recovers a field leaked into the one before it", () => {
  it("parses the answer on the first call with the leaked decisions as its own field", async () => {
    const { decisions: _d, ...rest } = clean;
    const leaked = { ...rest, problem: `${clean.problem}</problem>\n<parameter name="decisions">[]` };
    const { result, calls } = await run([leaked, clean]);
    const out = (await result) as { spec: { problem: string } };
    expect(calls).toHaveLength(1);
    expect(out.spec.problem).toBe(clean.problem);
  });
});
