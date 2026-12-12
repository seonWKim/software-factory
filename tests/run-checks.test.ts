// runChecks keeps the failing tests its whole output names, redacted, even when they sit before the tail (design 04-pre-push-gates).

import { describe, expect, it } from "vitest";
import { CHECK_TAIL_CHARS, type GateEntry } from "../src/shared/checks.js";
import { runChecks } from "../src/shared/run-checks.js";
import type { ExecResult, Sandbox, SandboxHandle } from "../src/shared/sandbox.js";

const handle = { id: "h1", workdir: "/runs/r1" } as SandboxHandle;
const failing = (stdout: string, redact: string[] = []) => {
  const sandbox = { exec: async (): Promise<ExecResult> => ({ exit_code: 1, stdout, stderr: "", timed_out: false }) as ExecResult } as unknown as Sandbox;
  const commands: GateEntry[] = [["npm", "test"]];
  return runChecks({ sandbox, handle, commands, env: {}, timeout_ms: 1000, signal: new AbortController().signal, redact });
};

describe("runChecks: failing_tests", () => {
  it("names a failing test that ran before the tail, with its first assertion line", async () => {
    const out = ["✖ adds two numbers (1.2ms)", "  AssertionError [ERR_ASSERTION]: expected 3 to equal 4", "x".repeat(CHECK_TAIL_CHARS + 100), "Building for production..."].join("\n");
    const round = await failing(out);
    expect(round.failed!.tail).not.toContain("adds two numbers");
    expect(round.failed!.failing_tests).toEqual(["adds two numbers: AssertionError [ERR_ASSERTION]: expected 3 to equal 4"]);
  });

  it("redacts the names like the tail", async () => {
    const round = await failing("not ok 1 - leaks sk-secret-1234\n", ["sk-secret-1234"]);
    expect(round.failed!.failing_tests).toEqual(["leaks [redacted]"]);
  });

  it("leaves the field out when the output names no test, and caps it at 10", async () => {
    expect((await failing("boom\n")).failed!.failing_tests).toBeUndefined();
    const many = Array.from({ length: 15 }, (_, i) => `not ok ${i + 1} - t${i}`).join("\n");
    expect((await failing(many)).failed!.failing_tests).toHaveLength(10);
  });
});
