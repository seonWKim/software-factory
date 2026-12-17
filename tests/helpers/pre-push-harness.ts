import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FactoryConfig } from "../../src/shared/config-types.js";
import type { Floor } from "../../src/shared/policy.js";
import type { GateEntry } from "../../src/shared/checks.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import type { DoneCheck, WorkItem, WorkerId } from "../../src/shared/types.js";
import { Worker } from "../../src/worker/index.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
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

// Shared by tests/pre-push-*.test.ts: the setup, fakes, check fixtures and git helpers of the pre-push checks.

export function commitFile(repo: string, path: string, content: string, msg: string): string {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git(repo, "add", "--", path);
  git(repo, "commit", "--quiet", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
}

export function removeFile(repo: string, path: string, msg: string): void {
  git(repo, "rm", "--quiet", "--", path);
  git(repo, "commit", "--quiet", "-m", msg);
}

/** Records every exec with its env, folder and output, so tests can see which commands got the test database URL. */
export class RecordingSandbox extends NoOpSandbox {
  execs: { cmd: string; env: Readonly<Record<string, string>>; cwd?: string; stdout?: string }[] = [];
  override async exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
    const e: (typeof this.execs)[number] = { cmd: cmd.join(" "), env: o.env, ...(o.cwd === undefined ? {} : { cwd: o.cwd }) };
    this.execs.push(e);
    const r = await super.exec(h, cmd, o);
    e.stdout = r.stdout;
    return r;
  }
}

/** Pushes to the local bare remote like the real broker (never a force push); records every forge call. */
export class GitPushBroker implements ToolBroker {
  calls: { ctx: ToolCallContext; name: string; args: Record<string, unknown> }[] = [];
  listTools(): ToolDescriptor[] {
    return [];
  }
  /** The GitHub broker's tools: the worker opens a PR and comments only through a broker that lists them. */
  allTools(): ToolDescriptor[] {
    return [...FAKE_GITHUB_TOOLS];
  }
  async call(ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const a = args as Record<string, unknown>;
    if (name === "forge.preflight") return { ok: true, content: {} };
    // The run's last step: the bare origin stands in for the forge, so the stored branch lands there at once;
    // outbound's push and PR (RFC 0015 M7) are logged into \`calls\` by the controller's FakeForge.
    if (name === STORE_BRANCH) {
      git(String(a.workdir), "push", "--quiet", "origin", `HEAD:refs/heads/${String(a.branch)}`);
      return { ok: true, content: { sha: git(String(a.workdir), "rev-parse", "HEAD").trim(), forge: true } };
    }
    this.calls.push({ ctx, name, args: a });
    return { ok: true, content: {} };
  }
  names() {
    return this.calls.map((c) => c.name);
  }
  pushes() {
    return this.calls.filter((c) => c.name === "forge.push_branch").map((c) => String(c.args.branch));
  }
  prBody() {
    return String(this.calls.find((c) => c.name === "forge.open_change")?.args.body ?? "");
  }
}

export const spec = {
  in_short: "AS-IS: a.\nTO-BE: b.",
  problem: "Change a",
  done_criteria: ["a changes"],
  // Manual: a test file check would run `repo.test_command` on it in every round (tests/done-checks-run.test.ts covers that).
  done_checks: [{ line: "a changes", manual: true, reason: "a person reads a" }],
  desired_output: "a",
  scope: "src only",
  allowed_paths: ["src/"],
  files_to_change: ["src/a.txt"],
  tier: 2,
  tier_reason: "small",
  estimated_lines: 10,
  estimated_files: 1,
};

/** A check that fails while `file` is in the work tree, printing `say`. */
export const failsWhile = (name: string, file: string, say: string, code = 1): string[] =>
  ["sh", "-c", `if [ -f ${file} ]; then echo '${say}'; exit ${code}; fi`, name];

export const TYPECHECK = failsWhile("typecheck", "src/type-error.txt", "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.", 2);
export const SQLITE = failsWhile("sqlite-tests", "src/sqlite-fail.txt", "FAIL tests/store-contract.test.ts > sqlite > claims a run");
export const LINT = failsWhile("lint", "src/lint-fail.txt", "src/a.ts:1:1 error no-unused-vars");
export const CHECKS = [TYPECHECK, SQLITE, LINT];

/** An agent step; a fix step may return its own answer object (a needs_human, say) instead of the default summary. */
export type AgentStep = (workdir: string, spec: AgentRunSpec) => unknown;

/** A bare origin with main (README, src/a.txt), a dev clone and a factory checkout. */
const repos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "README.md", "hi\n", "init");
  commitFile(dev, "src/a.txt", "a\n", "add a");
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
});

/**
 * A copy of the template's repositories. The implementer edits src/a.txt, commits, then runs `implement`. A fix
 * step (the prompt's "## Checks failed before push") runs `fix`.
 */
export async function setup(opts: {
  checks?: GateEntry[];
  implement?: AgentStep;
  fix?: AgentStep;
  scanner?: PatternEgressScanner;
  max_attempts?: number;
  /** Files committed to the base branch before the item starts. */
  base?: Record<string, string>;
  floors?: Floor[];
  /** The triage answer's done checks; absent: the one manual line of `spec`. */
  done_checks?: DoneCheck[];
  /** Merged into the repo config: test_command and test_selection. */
  repo?: Partial<FactoryConfig["repo"]>;
} = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const root = repos.copy();
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  for (const [path, content] of Object.entries(opts.base ?? {})) commitFile(repo, path, content, `base: ${path}`);
  if (opts.base) git(repo, "push", "--quiet", "origin", "HEAD:main");

  const cfg: FactoryConfig = {
    ...config,
    repo: { ...config.repo, path: repo, check_commands: opts.checks ?? CHECKS, ...opts.repo },
    settings: { ...config.settings, defaults: { ...config.settings.defaults, max_attempts: opts.max_attempts ?? 3, ...(opts.floors ? { floors: opts.floors } : {}) } },
  };
  let implementCount = 0;
  const fixSteps: AgentRunSpec[] = [];
  const reply = (): Partial<AgentRunResult> => ({ output: { summary: "changed a", next_steps: "none" } });
  const runner = new FakeRunner({
    triage: () => ({ output: { ...spec, done_checks: opts.done_checks ?? spec.done_checks } }),
    implement: (s) => {
      if (s.prompt.includes("## Checks failed before push")) {
        fixSteps.push(s);
        const answer = opts.fix?.(s.sandbox.workdir, s);
        return typeof answer === "object" && answer !== null ? (answer as Partial<AgentRunResult>) : reply();
      }
      implementCount++;
      commitFile(s.sandbox.workdir, "src/a.txt", `a from the implementer, run ${implementCount}\n`, `implementer edits a (${implementCount})`);
      opts.implement?.(s.sandbox.workdir, s);
      return reply();
    },
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const source = new FakeSource();
  const sandbox = new RecordingSandbox(join(repo, ".worktrees"));
  const broker = new GitPushBroker();
  const storage = new MemoryStorage();
  const log = recordingLog();
  const scanner = opts.scanner ?? cleanScanner;
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
  const controller = new ControllerRole({ store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config: cfg, log, scanner });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker, storage, clock, config: cfg,
    prompts: { triage: "T", implement: "I", review: "R", resolve: "S" }, log, scanner, toolEnv, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(5);
  const approveAndImplement = async (): Promise<WorkItem> => {
    source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
    await step();
    source.queue.push({ kind: "spec_approved", source: src, comment_id: "500", approver: alice });
    await step();
    return (await store.getWorkItemBySource("github_issue", src.id))!;
  };
  const remoteHas = (ref: string) => {
    try {
      git(origin, "rev-parse", "--verify", "--quiet", ref);
      return true;
    } catch {
      return false;
    }
  };
  const implementRuns = async (id: string) => (await store.listRuns(id as WorkItem["id"])).filter((r) => r.kind === "implement");
  const checkExecs = () => sandbox.execs.filter((e) => e.cmd.startsWith("sh -c"));
  return {
    store, source, sandbox, broker, runner, controller, worker, clock, log, step, approveAndImplement, origin, cfg,
    remoteHas, implementRuns, fixSteps, checkExecs, implementCount: () => implementCount,
  };
}

/** The fix step that removes `file` and commits. */
export const fixBy = (file: string): AgentStep => (wd) => removeFile(wd, file, `fix: remove ${file}`);
