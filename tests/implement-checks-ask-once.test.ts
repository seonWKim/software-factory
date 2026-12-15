import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { WorkItem, WorkerId } from "../src/shared/types.js";
import { autoGrants } from "../src/controller/units/run-results/auto-grant.js";
import { LiveSettings, baseFromConfig } from "../src/core/settings.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { Worker } from "../src/worker/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import type { AgentRunResult, AgentRunSpec } from "../src/shared/agent-runner.js";
import { STORE_BRANCH, type ToolBroker, type ToolCallContext, type ToolDescriptor, type ToolResult } from "../src/shared/tool-broker.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FAKE_GITHUB_TOOLS } from "./helpers/fakes/broker.js";
import { FakeAuth, FakeRunner, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, recordingLog, runComments } from "./helpers/fakes/config.js";
import { git, gitTemplate } from "./helpers/git-fixture.js";
import { newStore } from "./helpers/store.js";

// Ask once (design 04-pre-push-gates, 2026-11-30): an implement run whose checks fail on several test files outside
// allowed_paths asks one question naming all of them, never one file per ask.

const OLD = "Old label text";
const LABEL_TEST = "tests/label.test.ts";
const VIEW_TEST = "tests/label-view.test.ts";

function commitFile(repo: string, path: string, content: string, msg: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git(repo, "add", "--", path);
  git(repo, "commit", "--quiet", "-m", msg);
}

/** Pushes to the local bare remote like the real broker; records every other call. */
class GitPushBroker implements ToolBroker {
  calls: { ctx: ToolCallContext; name: string; args: Record<string, unknown> }[] = [];
  listTools(): ToolDescriptor[] {
    return [];
  }
  allTools(): ToolDescriptor[] {
    return [...FAKE_GITHUB_TOOLS];
  }
  async call(ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const a = args as Record<string, unknown>;
    if (name === "forge.preflight") return { ok: true, content: {} };
    if (name === STORE_BRANCH) {
      git(String(a.workdir), "push", "--quiet", "origin", `HEAD:refs/heads/${String(a.branch)}`);
      return { ok: true, content: { sha: git(String(a.workdir), "rev-parse", "HEAD").trim(), forge: true } };
    }
    this.calls.push({ ctx, name, args: a });
    return { ok: true, content: {} };
  }
}

/** The check: each of the two test files fails while it still asserts OLD and src/label.txt no longer has it. */
const BOTH = ["sh", "-c", [LABEL_TEST, VIEW_TEST].map((t) => `if grep -q '${OLD}' ${t} && ! grep -q '${OLD}' src/label.txt; then echo ' FAIL  ${t} > shows the label'; f=1; fi`).join("; ") + "; exit ${f:-0}", "label-tests"];

const repos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "src/label.txt", `title: ${OLD}\n`, "add the label");
  commitFile(dev, LABEL_TEST, `expect(label()).toBe("${OLD}");\n`, "add the label test");
  commitFile(dev, VIEW_TEST, `expect(view()).toContain("${OLD}");\n`, "add the view test");
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
});

/** A fix step that changes nothing and stops, asking for `paths`. */
const asks = (paths: string[]): Partial<AgentRunResult> => ({ output: { needs_human: { reason: `${paths.join(", ")} fails and is outside the allowed paths`, question: "allow it?", paths } } });

/** An item whose implementer changes the label (removing OLD); the fix step answers `fix`, and after an in-run grant updates both tests. */
async function setup(opts: { fix?: () => Partial<AgentRunResult>; max_attempts?: number; grant?: boolean }) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const repo = join(repos.copy(), "repo");
  const cfg: FactoryConfig = {
    ...config, repo: { ...config.repo, path: repo, check_commands: [BOTH] },
    settings: { ...config.settings, defaults: { ...config.settings.defaults, max_attempts: opts.max_attempts ?? 3 } },
  };
  const spec = {
    in_short: "AS-IS: a.\nTO-BE: b.", problem: "Change the label", done_criteria: ["the label changes"],
    done_checks: [{ line: "the label changes", manual: true, reason: "a person reads it" }],
    desired_output: "a new label", scope: "src only", allowed_paths: ["src/"], files_to_change: ["src/label.txt"],
    tier: 2, tier_reason: "small", estimated_lines: 10, estimated_files: 1,
  };
  let n = 0;
  const fixPrompts: string[] = [];
  const done = { output: { summary: "changed the label", next_steps: "none" } };
  const runner = new FakeRunner({
    triage: () => ({ output: spec }),
    implement: (s: AgentRunSpec) => {
      if (s.prompt.includes("## Checks failed before push")) {
        fixPrompts.push(s.prompt);
        if (!s.prompt.includes(GRANTED_NOTE)) return opts.fix?.() ?? done;
        // After the in-run grant (design 04-pre-push-gates, 2026-12-05) the fix step updates both tests.
        for (const t of [LABEL_TEST, VIEW_TEST]) commitFile(s.sandbox.workdir, t, `expect(label()).toBe("New label (1)");\n`, `follow the label in ${t}`);
        return done;
      }
      n++;
      const wd = s.sandbox.workdir;
      commitFile(wd, "src/label.txt", `title: New label (${n})\n`, `change the label (${n})`);
      return done;
    },
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const source = new FakeSource();
  const broker = new GitPushBroker();
  const log = recordingLog();
  const toolEnv = { PATH: process.env.PATH ?? "", HOME: dirname(repo), GIT_CONFIG_GLOBAL: "/dev/null" };
  const settings = () => new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store });
  const controller = new ControllerRole({
    store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config: cfg, log, scanner: cleanScanner,
    settings: settings(), repeated_failure_rule: false,
  });
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox: new NoOpSandbox(join(repo, ".worktrees")), runner, broker, storage: new MemoryStorage(), clock, config: cfg,
    prompts: { triage: "T", implement: "I", review: "R", resolve: "S" }, log, scanner: cleanScanner, toolEnv, awake: new NoKeepAwake(), settings: settings(),
  });
  await store.setSettingOverride({ key: "auto_grant_test_paths", project: "", value: String(opts.grant ?? false), actor: "local:owner" });
  const step = async () => {
    await controller.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await controller.tickRuns();
    await controller.tickRuns();
  };
  const src = issueRef(7);
  const item = async (): Promise<WorkItem> => (await store.getWorkItemBySource("github_issue", src.id))!;
  const run = async () => {
    source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
    await step();
    source.queue.push({ kind: "spec_approved", source: src, comment_id: "700", approver: alice });
    await step();
    return item();
  };
  const implementRuns = async () => (await store.listRuns((await item()).id)).filter((r) => r.kind === "implement");
  const comments = async (key: string) => (await runComments(store, (await item()).id)).filter((c) => c.marker.includes(`factory:${key}:`));
  const grants = async () => autoGrants(await store.listStateChanges((await item()).id));
  return { run, item, implementRuns, comments, grants, fixPrompts };
}

const GRANTED_NOTE = "The factory added these failing test files to the allowed paths";
const retryLines = (body: string) => body.split("\n").filter((l) => l.startsWith("/retry +paths"));

// Real git clone/push work per test, so 60 s.
describe("an implement run with two failing test files outside allowed_paths", { timeout: 60_000 }, () => {
  it("asks once: one push-blocked comment and one reply naming both files, though the fix step asked for one", async () => {
    const f = await setup({ fix: () => asks([VIEW_TEST]), max_attempts: 1 });
    await f.run();
    const runs = await f.implementRuns();
    expect(runs.map((r) => (r.outcome?.status === "failed" ? r.outcome.error_code : r.status))).toEqual(["checks_failed"]);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "max_attempts" });
    const posted = await f.comments("checks");
    expect(posted.map((c) => c.marker)).toEqual([`<!-- factory:checks:${runs[0]!.id} -->`]);
    const body = posted[0]!.body;
    expect(body).toContain("Failing test files outside allowed_paths");
    for (const t of [LABEL_TEST, VIEW_TEST]) expect(body).toContain(`- \`${t}\``);
    // One reply allowing both; the file the fix step asked for comes first.
    expect(retryLines(body)).toEqual([`/retry +paths ${VIEW_TEST} ${LABEL_TEST}`]);
    // The stored detail, which the owner reads on the blocked item, names both too.
    const outcome = runs[0]!.outcome as { detail: string };
    expect(outcome.detail).toContain(`outside allowed_paths: ${VIEW_TEST}, ${LABEL_TEST}`);
  });

  it("tells the fix step both files and to answer needs_human once with all of them", async () => {
    const f = await setup({ max_attempts: 1 });
    await f.run();
    expect(f.fixPrompts).toHaveLength(1);
    const note = f.fixPrompts[0]!.split("\n").find((l) => l.startsWith("These failing test files are outside the allowed paths"));
    expect(note).toContain(`\`${LABEL_TEST}\``);
    expect(note).toContain(`\`${VIEW_TEST}\``);
    expect(note).toContain("answer needs_human once with all of them");
  });

  it("a fix step that asks for both gets both in one in-run grant, and the same run passes", async () => {
    const f = await setup({ fix: () => asks([LABEL_TEST, VIEW_TEST]), grant: true });
    await f.run();
    const grants = await f.grants();
    expect(grants.map((g) => JSON.parse(String(g.detail?.added_paths)))).toEqual([[LABEL_TEST, VIEW_TEST]]);
    expect((await f.item()).allowed_paths).toEqual(["src/", LABEL_TEST, VIEW_TEST]);
    const runs = await f.implementRuns();
    expect(runs.map((r) => (r.outcome?.status === "failed" ? r.outcome.error_code : r.status))).toEqual(["succeeded"]);
  });
});
