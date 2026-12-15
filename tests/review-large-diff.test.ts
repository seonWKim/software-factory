import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { WorkerId, WorkItem } from "../src/shared/types.js";
import { Worker } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ClaudeCodeRunner } from "../src/impl/runner/claude-code-runner.js";
import { PROMPT_FILE, STDIN_PROMPT_MAX } from "../src/impl/runner/prompt-file.js";
import type { AgentRunner, AgentRunSpec } from "../src/shared/agent-runner.js";
import type { ExecResult, Sandbox } from "../src/shared/sandbox.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { FakeAuth, FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, prompts, silent, triageSpec } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// docs/plugins/agent-runner.md, claude-code, Long prompts: a review of a diff over 10 MB failed every attempt with
// "piped stdin input exceeds 10MB". Here a whole review runs on the Claude Code runner over a fake harness: the
// review prompt built from an 11 MB diff must reach the reviewer through the prompt file, never on stdin, with or
// without images (stream-json input).

const TEN_MB = 10 * 1024 * 1024;
const DIFF = `+${"x".repeat(TEN_MB + 1024 * 1024)}\n+END-OF-DIFF\n`;
const IMAGE = { media_type: "image/png", data: "aW1n" } as const;
const PASS = { verdict: "pass", tier: 2, findings: [], summary: "fine" };

/** What the harness got for one call: its stdin, and the prompt file as it was when the harness started. */
type Call = { stdin: string; file: string | null };

/** The review step on a real ClaudeCodeRunner whose harness is faked; every other step on a FakeRunner. */
function reviewRunner(images: boolean) {
  const homes = tempDir("sf-review-large-diff-");
  const calls: Call[] = [];
  const harness: Sandbox = {
    create: async () => ({ id: "s", workdir: "/w" }),
    updateBase: async () => "base",
    exec: async (_h, _argv, opts): Promise<ExecResult> => {
      const stdin = opts?.stdin ?? "";
      const path = /`([^`]*prompt\.md)`/.exec(stdin)?.[1] ?? null;
      calls.push({ stdin, file: path && existsSync(path) ? readFileSync(path, "utf8") : null });
      const result = { type: "result", subtype: "success", is_error: false, result: "ok", structured_output: PASS };
      return { exit_code: 0, signal: null, stdout: `${JSON.stringify(result)}\n`, stderr: "", timed_out: false };
    },
    copyIn: async () => {},
    copyOut: async () => {},
    destroy: async () => {},
  };
  const claude = new ClaudeCodeRunner({
    sandbox: harness,
    secrets: { get: async () => ({ reveal: () => "x" }) as never, valuesForScan: async () => [] },
    claudeConfigDir: join(homes, "cfg"),
    homesDir: homes,
    models: { cheap: "haiku", standard: "sonnet", strong: "opus" },
  });
  const fake = new FakeRunner({
    triage: () => ({ output: triageSpec }),
    implement: () => ({ output: { summary: "s", next_steps: "n" } }),
  });
  const runner: AgentRunner = {
    get exposes_tools() {
      return claude.exposes_tools;
    },
    run: (spec: AgentRunSpec) => (spec.role === "review" ? claude.run(images ? { ...spec, images: [IMAGE] } : spec) : fake.run(spec)),
  };
  return { runner, calls };
}

async function reviewLargeDiff(images: boolean) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const sandbox = new FakeSandbox();
  sandbox.diff = DIFF;
  const broker = new FakeBroker();
  const forge = new FakeForge(source, broker.calls);
  const { runner, calls } = reviewRunner(images);
  const controller = new ControllerRole({ store, source, forge, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(), clock, config, prompts, log: silent,
    scanner: cleanScanner, toolEnv: { PATH: "/usr/bin" }, awake: new NoKeepAwake(), prRef: (pr) => forge.prRef(pr),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(901);
  source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
  await step();
  source.queue.push({ kind: "spec_approved", source: src, comment_id: "300", approver: alice });
  await step();
  const item = (await store.getWorkItemBySource("github_issue", src.id)) as WorkItem;
  const reviews = (await store.listRuns(item.id)).filter((r) => r.kind === "review");
  return { calls, reviews };
}

describe("a review of a diff over 10 MB reads the diff from a file, not from stdin", () => {
  for (const images of [false, true]) {
    it(images ? "with images: the stream-json text block names the file, the image stays" : "without images: stdin names the file", async () => {
      const { calls, reviews } = await reviewLargeDiff(images);
      expect(reviews.length).toBeGreaterThan(0);
      expect(reviews[0]!.outcome).toMatchObject({ status: "succeeded", data: { review: { verdict: "pass" } } });
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(c.stdin.length).toBeLessThanOrEqual(STDIN_PROMPT_MAX);
      const first = calls[0]!;
      expect(first.stdin).toContain(PROMPT_FILE);
      expect(first.stdin).not.toContain("END-OF-DIFF");
      expect(first.file).toContain("## Diff");
      expect(first.file).toContain("+END-OF-DIFF");
      if (images) expect(first.stdin).toContain(`"type":"image"`);
    }, 60_000);
  }
});
