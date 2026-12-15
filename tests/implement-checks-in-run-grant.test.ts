import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { WorkItem, WorkerId } from "../src/shared/types.js";
import { AUTO_GRANT, IN_RUN_GRANT, autoGrants } from "../src/controller/units/run-results/auto-grant.js";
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

// The in-run grant (design 04-pre-push-gates, 2026-12-05): an implement run whose checks fail, after the fix step, only
// in test files outside allowed_paths that pass on the base gets those files in the same run, stored on the item, and
// one more fix step; no needs_human and no new run. A source file outside allowed_paths still asks the owner, and the
// grant shares the item's budget with the controller's needs-human grant: 3 grants; its test files add nothing to the 6 ordinary-file total (design 05-restart-asks, 2026-12-11).

const OLD = "Old label text";
const LABEL_TEST = "tests/label.test.ts";
const SOURCE = "lib/other.ts";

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

/** The label test: fails while it still asserts OLD and src/label.txt no longer has it; on the base it passes. */
const LABEL = ["sh", "-c", `if grep -q '${OLD}' ${LABEL_TEST} && ! grep -q '${OLD}' src/label.txt; then echo ' FAIL  ${LABEL_TEST} > shows the label'; exit 1; fi`, "label-tests"];

const repos = gitTemplate((root) => {
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, dev);
  commitFile(dev, "src/label.txt", `title: ${OLD}\n`, "add the label");
  commitFile(dev, LABEL_TEST, `expect(label()).toBe("${OLD}");\n`, "add the label test");
  git(dev, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", origin, join(root, "repo"));
});

const GRANTED_NOTE = "The factory added these failing test files to the allowed paths";

/**
 * An item whose implementer changes the label (removing OLD); the first fix step answers `fix` (by default it changes
 * nothing), and a fix step after a grant updates the label test.
 */
async function setup(opts: { fix?: () => Partial<AgentRunResult>; grant?: boolean; granted_before?: string[][] } = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const repo = join(repos.copy(), "repo");
  const cfg: FactoryConfig = {
    ...config, repo: { ...config.repo, path: repo, check_commands: [LABEL] },
    settings: { ...config.settings, defaults: { ...config.settings.defaults, max_attempts: 1 } },
  };
  const spec = {
    in_short: "AS-IS: a.\nTO-BE: b.", problem: "Change the label", done_criteria: ["the label changes"],
    done_checks: [{ line: "the label changes", manual: true, reason: "a person reads it" }],
    desired_output: "a new label", scope: "src only", allowed_paths: ["src/"], files_to_change: ["src/label.txt"],
    tier: 2, tier_reason: "small", estimated_lines: 10, estimated_files: 1,
  };
  const fixPrompts: string[] = [];
  let mains = 0;
  const done = { output: { summary: "changed the label", next_steps: "none" } };
  const runner = new FakeRunner({
    triage: () => ({ output: spec }),
    implement: (s: AgentRunSpec) => {
      const wd = s.sandbox.workdir;
      if (s.prompt.includes("## Checks failed before push")) {
        fixPrompts.push(s.prompt);
        if (!s.prompt.includes(GRANTED_NOTE)) return opts.fix?.() ?? done;
        commitFile(wd, LABEL_TEST, `expect(label()).toBe("New label");\n`, "follow the label in its test");
        return done;
      }
      mains++;
      commitFile(wd, "src/label.txt", "title: New label\n", "change the label");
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
  await store.setSettingOverride({ key: "auto_grant_test_paths", project: "", value: String(opts.grant ?? true), actor: "local:owner" });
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
    for (const [i, added] of (opts.granted_before ?? []).entries()) {
      // An earlier automatic grant on the item (the controller's needs-human grant) that added `added`, stored before this run.
      const it = await item();
      const r = await store.transition({ id: it.id, expected_version: it.version, patch: {}, actor: { kind: "system", id: "system:controller" }, reason: "retry_requested", detail: { [AUTO_GRANT]: true, run_id: `run_earlier_${i}`, added_paths: JSON.stringify(added) } });
      expect(r.ok).toBe(true);
    }
    source.queue.push({ kind: "spec_approved", source: src, comment_id: "700", approver: alice });
    await step();
    return item();
  };
  const implementRuns = async () => (await store.listRuns((await item()).id)).filter((r) => r.kind === "implement");
  const comments = async (key: string) => (await runComments(store, (await item()).id)).filter((c) => c.marker.includes(`factory:${key}:`));
  const inRunGrants = async () => (await store.listStateChanges((await item()).id)).filter((c) => c.reason === IN_RUN_GRANT);
  const outcomes = async () => (await implementRuns()).map((r) => (r.outcome?.status === "failed" ? r.outcome.error_code : r.status));
  return { run, item, implementRuns, comments, inRunGrants, outcomes, fixPrompts, mains: () => mains, origin: join(dirname(repo), "origin.git") };
}

// Real git clone/push work per test, so 60 s.
describe("the in-run grant of failing test files", { timeout: 60_000 }, () => {
  it("grants a test file that fails here and passes on the base, and the fix step runs again in the same run: no needs_human, no new run", async () => {
    const f = await setup();
    const it0 = await f.run();
    expect(await f.outcomes()).toEqual(["succeeded"]);
    expect(f.mains()).toBe(1);
    expect(f.fixPrompts).toHaveLength(2);
    expect(f.fixPrompts[0]).not.toContain(GRANTED_NOTE);
    expect(f.fixPrompts[1]).toContain(`${GRANTED_NOTE} because they fail on this branch and pass on the base: \`${LABEL_TEST}\``);
    const item = await f.item();
    expect(item.allowed_paths).toEqual(["src/", LABEL_TEST]);
    expect(item.blocked_reason).toBe("merge_pending"); // past review, at the merge gate: never asked for paths
    expect((await f.comments("checks"))).toEqual([]);
    // The pushed branch has the test file's update.
    expect(git(f.origin, "show", `refs/heads/factory/${it0.id}:${LABEL_TEST}`)).toContain("New label");
  });

  it("stores the grant on the item as an auto_grant state change with the run id, and the comment names each granted file", async () => {
    const f = await setup();
    await f.run();
    const [run] = await f.implementRuns();
    const grants = await f.inRunGrants();
    expect(grants).toHaveLength(1);
    expect(grants[0]!.detail).toMatchObject({ [AUTO_GRANT]: true, run_id: run!.id });
    expect(JSON.parse(String(grants[0]!.detail?.added_paths))).toEqual([LABEL_TEST]);
    expect(autoGrants(grants)).toEqual(grants); // the controller counts it toward MAX_AUTO_GRANTS
    const posted = await f.comments("auto-grant");
    expect(posted.map((c) => c.marker)).toEqual([`<!-- factory:auto-grant:${run!.id} -->`]);
    expect(posted[0]!.body).toContain(`- \`${LABEL_TEST}\``);
  });

  it("a third automatic grant on the same item still happens", async () => {
    const f = await setup({ granted_before: [[], ["tests/a.test.ts"]] });
    await f.run();
    expect(await f.outcomes()).toEqual(["succeeded"]);
    expect(await f.inRunGrants()).toHaveLength(1);
    expect((await f.comments("auto-grant"))[0]!.body).toContain("Up to 3 automatic grants happen per item, at most 6 of their files ordinary (test files do not count)");
  });

  it("test files granted before do not count toward the 6-file total", async () => {
    const f = await setup({ granted_before: [["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"], ["tests/d.test.ts", "tests/e.test.ts", "tests/f.test.ts"]] });
    await f.run();
    expect(await f.outcomes()).toEqual(["succeeded"]);
    expect(await f.inRunGrants()).toHaveLength(1);
  });

  it("a fourth automatic grant on the same item waits for the owner", async () => {
    const f = await setup({ granted_before: [[], [], []] });
    await f.run();
    expect(await f.outcomes()).toEqual(["checks_failed"]);
    expect(await f.inRunGrants()).toEqual([]);
    const item = await f.item();
    expect(item.allowed_paths).toEqual(["src/"]);
    expect(item).toMatchObject({ blocked_on: "human" });
    expect(f.fixPrompts).toHaveLength(1);
    expect((await f.comments("checks"))[0]!.body).toContain(`/retry +paths ${LABEL_TEST}`);
  });

  it("a source file outside allowed_paths among the failing files stops for the owner and grants nothing", async () => {
    const f = await setup({ fix: () => ({ output: { needs_human: { reason: `${LABEL_TEST} and ${SOURCE} need changes`, question: "allow them?", paths: [LABEL_TEST, SOURCE] } } }) });
    await f.run();
    expect(await f.outcomes()).toEqual(["checks_failed"]);
    expect(await f.inRunGrants()).toEqual([]);
    expect(await f.comments("auto-grant")).toEqual([]);
    const item = await f.item();
    expect(item.allowed_paths).toEqual(["src/"]);
    expect(item).toMatchObject({ blocked_on: "human" });
    expect(f.fixPrompts).toHaveLength(1);
  });

  it("with auto_grant_test_paths off, nothing is granted and the run asks as before", async () => {
    const f = await setup({ grant: false });
    await f.run();
    expect(await f.outcomes()).toEqual(["checks_failed"]);
    expect(await f.inRunGrants()).toEqual([]);
    expect((await f.item()).allowed_paths).toEqual(["src/"]);
  });
});
