import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FactoryConfig } from "../../src/shared/config-types.js";
import type { DoneCheck } from "../../src/shared/types.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import type { WorkItem, WorkerId } from "../../src/shared/types.js";
import { Worker } from "../../src/worker/index.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import type { AgentRunResult, AgentRunSpec } from "../../src/shared/agent-runner.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../../src/shared/sandbox.js";
import { STORE_BRANCH, type ToolBroker, type ToolCallContext, type ToolDescriptor, type ToolResult } from "../../src/shared/tool-broker.js";
import { FakeForge } from "./fakes/forge.js";
import { FAKE_GITHUB_TOOLS } from "./fakes/broker.js";
import { FakeAuth, FakeRunner, MemoryStorage } from "./fakes/runner.js";
import { FakeSource } from "./fakes/source.js";
import { alice, cleanScanner, config, issueRef, recordingLog } from "./fakes/config.js";
import { git, gitTemplate } from "./git-fixture.js";
import { newStore } from "./store.js";
import { requestThenTick } from "./request-then-tick.js";

// Shared fixture of the done-check tests (done-checks-run, -missing-file, -round): the item's done checks run in the
// check round before push (design 04-pre-push-gates, RFC 0024 WP3 phase 2).

export function commitFile(repo: string, path: string, content: string, msg: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git(repo, "add", "--", path);
  git(repo, "commit", "--quiet", "-m", msg);
}

/** Records every exec, so a test sees which check commands ran with which arguments. */
export class RecordingSandbox extends NoOpSandbox {
  execs: string[][] = [];
  override async exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
    this.execs.push([...cmd]);
    return super.exec(h, cmd, o);
  }
}

/** Stores the branch in the bare origin, as the pre-push tests' broker does; logs every other call. */
export class GitPushBroker implements ToolBroker {
  calls: { ctx?: ToolCallContext; name: string; args: Record<string, unknown> }[] = [];
  listTools(): ToolDescriptor[] {
    return [];
  }
  allTools(): ToolDescriptor[] {
    return [...FAKE_GITHUB_TOOLS];
  }
  async call(_ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const a = args as Record<string, unknown>;
    if (name === "forge.preflight") return { ok: true, content: {} };
    if (name === STORE_BRANCH) {
      git(String(a.workdir), "push", "--quiet", "origin", `HEAD:refs/heads/${String(a.branch)}`);
      return { ok: true, content: { sha: git(String(a.workdir), "rev-parse", "HEAD").trim(), forge: true } };
    }
    this.calls.push({ name, args: a });
    return { ok: true, content: {} };
  }
  prBody(): string {
    return String(this.calls.find((c) => c.name === "forge.open_change")?.args.body ?? "");
  }
}

/** The test command: with no file it passes; with files it fails, vitest-style, on a missing one or the first one that holds "broken". */
export const TESTS = ["sh", "-c", 'for f; do [ -e "$f" ] || { echo "No test files found, exiting with code 1"; exit 1; }; if grep -q broken "$f"; then echo " FAIL  $f > checks the line"; exit 1; fi; done', "tests"];
export const TYPECHECK = ["sh", "-c", "exit 0", "typecheck"];
export const NEW_TEST = "tests/new.test.ts";
export const EXISTING = ["tests/data-table-docs.test.ts", "tests/table-docs-extra.test.ts"];
export const LINES = ["the new test passes", "the whole suite passes", "the page looks right"];

export const repos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "src/a.txt", "a\n", "add a");
  for (const f of EXISTING) commitFile(dev, f, "passes\n", `add ${f}`);
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
});

type AgentStep = (workdir: string, spec: AgentRunSpec) => void;

/** One item through triage (with `done_checks`) and approval; the implementer runs `implement`, a fix step `fix`. */
export async function setup(o: { done_checks: DoneCheck[]; implement: AgentStep; fix?: AgentStep }) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const root = repos.copy();
  const repo = join(root, "repo");
  const cfg: FactoryConfig = {
    ...config,
    repo: { ...config.repo, path: repo, test_command: TESTS, check_commands: [TYPECHECK, TESTS] },
    settings: { ...config.settings, defaults: { ...config.settings.defaults, max_attempts: 2 } },
  };
  const spec = {
    in_short: "AS-IS: a.\nTO-BE: b.", problem: "Change a", done_criteria: LINES, done_checks: o.done_checks, desired_output: "a",
    scope: "src and tests", allowed_paths: ["src/", "tests/"], files_to_change: ["src/a.txt"], tier: 2, tier_reason: "small",
    estimated_lines: 10, estimated_files: 2,
  };
  const fixSteps: AgentRunSpec[] = [];
  const reply = (): Partial<AgentRunResult> => ({ output: { summary: "changed a", next_steps: "none" } });
  const runner = new FakeRunner({
    triage: () => ({ output: spec }),
    implement: (s) => {
      if (s.prompt.includes("## Checks failed before push")) {
        fixSteps.push(s);
        o.fix?.(s.sandbox.workdir, s);
        return reply();
      }
      o.implement(s.sandbox.workdir, s);
      return reply();
    },
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const source = new FakeSource();
  const sandbox = new RecordingSandbox(join(repo, ".worktrees"));
  const broker = new GitPushBroker();
  const log = recordingLog();
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  const controller = new ControllerRole({ store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config: cfg, log, scanner: cleanScanner });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(), clock, config: cfg,
    prompts: { triage: "T", implement: "I", review: "R", resolve: "S" }, log, scanner: cleanScanner, toolEnv, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(7);
  source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
  await step();
  source.queue.push({ kind: "spec_approved", source: src, comment_id: "700", approver: alice });
  await step();
  const item = (await store.getWorkItemBySource("github_issue", src.id))!;
  const implementRuns = async () => (await store.listRuns(item.id as WorkItem["id"])).filter((r) => r.kind === "implement");
  /** The test command's runs (the check list's whole run and each test file check), as argv after the script. */
  const testRuns = () => sandbox.execs.filter((c) => c[2] === TESTS[2]).map((c) => c.slice(4));
  return { store, clock, cfg, step, item, fixSteps, broker, implementRuns, testRuns };
}

export const changeA: AgentStep = (wd) => commitFile(wd, "src/a.txt", "a changed\n", "change a");
/** A test file check; one the base lacks is marked new, as triage must (design 04-triage). */
export const testFile = (line: string, test_file = NEW_TEST, isNew = test_file === NEW_TEST): DoneCheck => ({ line, test_file, ...(isNew ? { new: true as const } : {}) });
export const manual = (line: string): DoneCheck => ({ line, manual: true, reason: "a person looks at the page" });
