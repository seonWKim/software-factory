import { describe, expect, it } from "vitest";
import type { RunOutcome } from "../src/core/types.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/interfaces/sandbox.js";
import { MAX_PR_FILES } from "../src/worker/support.js";
import { pipeline } from "./helpers/harness.js";
import { gates, settingsWith } from "./helpers/fakes/config.js";

// Every implement and resolve outcome carries the run's changed paths and base (design 05-dependencies, pr_files).

type Harness = Awaited<ReturnType<typeof pipeline>>;
const ASK = { reason: "The test breaks.", question: "Allow it?" };

/** A pipeline whose implement agent answers `output` with `changed` paths on its branch. */
async function run(output: Record<string, unknown>, changed: string[], tune?: (f: Harness) => void, cfg: Parameters<typeof pipeline>[0] = {}) {
  const f = await pipeline({ implement: () => ({ output }), ...cfg });
  f.sandbox.changedFiles = changed;
  tune?.(f);
  const it0 = await f.submit();
  await f.step();
  const [r] = await f.runs(it0, "implement");
  return { f, it0, outcome: r!.outcome as RunOutcome };
}

describe("an implement outcome's files", () => {
  it("needs_human stores the changed paths, capped at MAX_PR_FILES, and the base sha; the item's pr_files follows", async () => {
    const many = Array.from({ length: MAX_PR_FILES + 5 }, (_, i) => `src/a/f${String(i).padStart(4, "0")}.ts`);
    const { f, it0, outcome } = await run({ needs_human: ASK }, many);
    expect(outcome).toMatchObject({ status: "succeeded" });
    const data = (outcome as Extract<RunOutcome, { status: "succeeded" }>).data;
    expect(data.files).toEqual(many.slice(0, MAX_PR_FILES));
    expect(typeof data.base_sha).toBe("string");
    expect((await f.item(it0)).pr_files).toEqual(many.slice(0, MAX_PR_FILES));
  });

  it("already_done stores the same fields", async () => {
    const { outcome } = await run({ already_done: "It is on the base.", summary: "s", next_steps: "n" }, [], (f) => { f.sandbox.commits = []; });
    const data = (outcome as Extract<RunOutcome, { status: "succeeded" }>).data;
    expect(data).toMatchObject({ already_done: "It is on the base.", files: [] });
    expect(typeof data.base_sha).toBe("string");
  });

  it("a floor block stores the same fields, and the item's pr_files follows", async () => {
    const workflow = ".github/workflows/scope.yml";
    const { f, it0, outcome } = await run({ summary: "s", next_steps: "n" }, [workflow], (f) => {
      // The worker's floors changed after triage (as in tests/flow.test.ts): only the worker sees the raised floor.
      const raised = { ...f.config, settings: settingsWith({ floors: [...gates().floors, { prefix: ".github/workflows/", tier: 3 }] }) };
      for (const w of [f.w1, f.w2]) (w as unknown as { live: { config: () => unknown } }).live.config = () => raised;
    });
    const data = (outcome as Extract<RunOutcome, { status: "succeeded" }>).data;
    expect(data).toMatchObject({ floor_block: true, files: [workflow] });
    expect(typeof data.base_sha).toBe("string");
    expect((await f.item(it0)).pr_files).toEqual([workflow]);
  });

  it("a failed run stores the paths and base in its extra keys, and the item's pr_files follows", async () => {
    const { f, it0, outcome } = await run({ summary: "s", next_steps: "n", spec_conflict: "cannot" }, ["src/a/x.ts"]);
    expect(outcome).toMatchObject({ status: "failed", files: ["src/a/x.ts"] });
    expect(typeof (outcome as { base_sha?: unknown }).base_sha).toBe("string");
    expect((await f.item(it0)).pr_files).toEqual(["src/a/x.ts"]);
  });

  it("a failed diff read keeps the original error_code and stores files: []", async () => {
    const { outcome } = await run({ summary: "s", next_steps: "n", spec_conflict: "cannot" }, ["src/a/x.ts"], (f) => {
      const exec = f.sandbox.exec.bind(f.sandbox);
      f.sandbox.exec = async (h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> =>
        cmd.includes("mktemp") ? { exit_code: 1, signal: null, stdout: "", stderr: "no tmp", timed_out: false } : exec(h, cmd, o);
    });
    expect(outcome).toMatchObject({ status: "failed", error_code: "spec_conflict", files: [] });
    expect(typeof (outcome as { base_sha?: unknown }).base_sha).toBe("string");
  });

  it("a failure before the run's folder exists stores files: [] and base_sha null", async () => {
    const { outcome } = await run({ summary: "s", next_steps: "n" }, [], (f) => {
      f.sandbox.updateBase = async () => { throw new Error("offline"); };
    });
    expect(outcome).toMatchObject({ status: "failed", files: [], base_sha: null });
  });
});
