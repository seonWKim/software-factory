import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { WorkerId } from "../src/shared/types.js";
import { WRITE_TOOLS, Worker } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { BASH_REFUSAL, MAX_TOOL_ROUNDS, OpenAICompatibleRunner } from "../src/impl/runner/openai-compatible-runner.js";
import type { ScriptedResponse } from "./helpers/fake-openai-server.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeAuth, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, config as fakeConfig, issueRef, prompts, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import { KEY, MODELS, MapSecrets, body, final, serve, toolCall, toolMessages, useFakeServers } from "./helpers/openai-compatible-runner-fixtures.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

useFakeServers();

const TRIAGE_OUT = {
  in_short: "AS-IS: nothing checks the scope.\nTO-BE: CI checks the scope.",
  problem: "Add a CI scope gate",
  decisions: [],
  done_criteria: ["CI fails when files outside allowed_paths change"],
  done_checks: [{ line: "CI fails when files outside allowed_paths change", test_file: "tests/scope-gate.test.ts" }],
  desired_output: "workflow + test",
  in_scope: ["CI"],
  out_of_scope: ["the rest"],
  allowed_paths: [".github/workflows/"],
  files_to_change: [".github/workflows/scope.yml"],
  tier: 2,
  tier_reason: "CI config",
  estimated_lines: 40,
  estimated_files: 2,
};

async function factoryWith(script: ScriptedResponse[]) {
  const s = await serve(...script);
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const sandbox = new FakeSandbox();
  const scanner = new PatternEgressScanner(async () => [KEY]);
  // Specs auto-approved (tier 2 < 3), so implement and review follow triage.
  const cfg = { ...fakeConfig, dials: { spec_gate_min_tier: 3 as const, auto_merge_max_tier: 0 as const } };
  const runner = new OpenAICompatibleRunner({ sandbox, secrets: new MapSecrets({ OPENAI_COMPATIBLE_API_KEY: KEY }), config: { base_url: s.baseUrl, models: MODELS } });
  const controller = new ControllerRole({ store, source, forge: new FakeForge(), auth: new FakeAuth(), clock, config: cfg, log: silent, scanner, repeated_failure_rule: false });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker: new FakeBroker(), storage: new MemoryStorage(), clock, config: cfg, prompts,
    log: silent, scanner, toolEnv: { PATH: "/usr/bin" }, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  source.queue.push({ kind: "item_requested", source: issueRef(1), requester: alice, title: "CI gate", body: "please" });
  await step();
  const item = (await store.getWorkItemBySource("github_issue", issueRef(1).id))!;
  return { s, store, item, runs: () => store.listRuns(item.id) };
}

describe("through the worker", () => {
  it("a triage, an implement and a review run each complete end to end", async () => {
    const f = await factoryWith([
      toolCall("Glob", { pattern: "**/*.yml" }),
      final(TRIAGE_OUT),
      toolCall("Bash", { command: "npm test" }),
      final({ summary: "added the gate", next_steps: "none" }),
      final({ verdict: "pass", tier: 2, findings: [], summary: "looks right" }),
    ]);
    const runs = await f.runs();
    expect(runs.map((r) => [r.kind, r.outcome?.status])).toEqual([
      ["triage", "succeeded"],
      ["implement", "succeeded"],
      ["review", "succeeded"],
    ]);
    expect((await f.store.getWorkItem(f.item.id))!).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    // Each role got the worker's tools, and Bash was refused inside the implement run.
    expect(body(f.s, 0).tools!.map((t) => t.function.name)).toEqual(["Read", "Glob", "Grep"]);
    expect(body(f.s, 2).tools!.map((t) => t.function.name)).toEqual(WRITE_TOOLS.map((t) => t.name));
    expect(toolMessages(f.s, 3)).toEqual([`error: ${BASH_REFUSAL}`]);
    expect(f.s.requests).toHaveLength(5);
  });

  it("an answer that does not match the schema ends the run as invalid_output", async () => {
    const f = await factoryWith([final("not json"), final({ ...TRIAGE_OUT, tier: 9 }), final("x"), final("x")]);
    const triage = (await f.runs()).filter((r) => r.kind === "triage");
    expect(triage[0]!.outcome).toMatchObject({ status: "failed", error_code: "invalid_output" });
  });

  it("a loop past the maximum tool rounds ends the run as agent_failed", async () => {
    const script = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, () => toolCall("Glob", { pattern: "*" }));
    const f = await factoryWith(script);
    const triage = (await f.runs()).filter((r) => r.kind === "triage");
    expect(triage[0]!.outcome).toMatchObject({ status: "failed", error_code: "agent_failed" });
  });
});
