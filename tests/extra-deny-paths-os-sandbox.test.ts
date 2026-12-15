import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Loaded, extraDenyRunner } from "../src/load-config.js";
import { OS_SANDBOX_REQUIRED, osSandboxRunner } from "../src/core/extra-deny-paths.js";
import { Plugins } from "../src/plugin-set.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import { FakeRunner, FakeSandbox } from "./helpers/fakes/runner.js";
import { pipeline } from "./helpers/harness.js";
import { buildGoldenRunDeps } from "../src/golden.js";
import { runCanary } from "../src/canary.js";
import { skillEvalRun } from "../src/skill-evals.js";
import { withPlugin } from "../src/plugins.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";
import { REPO_ROOT, load, rewrite, root } from "./helpers/extra-deny-paths.js";

afterEach(() => vi.unstubAllEnvs());

describe("with no OS sandbox", () => {
  const spec = (): AgentRunSpec => ({ role: "implement", signal: new AbortController().signal } as AgentRunSpec);
  const off = async () => ({ reads: { enforced: false, why: "the codex runner has no OS sandbox" }, writes: { enforced: false, why: "" }, network: { enforced: false, why: "" } });
  const on = async () => ({ reads: { enforced: true, why: "a probe read was refused" }, writes: { enforced: true, why: "" }, network: { enforced: true, why: "" } });

  it("a run with the key set is refused before it starts, and is never run unprotected", async () => {
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    const loaded = await load(dir);
    const inner = new FakeRunner({ implement: () => ({}) });
    const probe = vi.fn(off);
    const runner = osSandboxRunner(loaded.file, inner, probe);
    const r = await runner.run(spec());
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(new RegExp(`^${OS_SANDBOX_REQUIRED}: extra_deny_paths is set and the OS sandbox is not available \\(the codex runner has no OS sandbox\\)`));
    await runner.run(spec());
    expect(inner.specs).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(1);
    // With the OS sandbox: the run goes through.
    const ok = osSandboxRunner(loaded.file, inner, on);
    expect((await ok.run(spec())).status).toBe("completed");
    expect(inner.specs).toHaveLength(1);
  });

  it("with the key absent, runs go through and nothing is probed", async () => {
    const { dir } = root();
    const loaded = await load(dir);
    const inner = new FakeRunner({ implement: () => ({}) });
    const probe = vi.fn(off);
    expect(osSandboxRunner(loaded.file, inner, probe)).toBe(inner);
    expect(probe).not.toHaveBeenCalled();
  });

  /** `loaded` with `runner` selected as a runner with no OS sandbox (so the real probe answers at once), and a fake sandbox and model. */
  function noOsSandbox(loaded: Loaded, runner: FakeRunner): Loaded {
    let registry = withPlugin(loaded.registry, "runner", "no-os-sandbox", () => runner);
    registry = withPlugin(registry, "sandbox", "fake-sandbox", () => new FakeSandbox());
    const llm: LLMProvider = { complete: async () => ({ text: "{}", parsed: { answers: [] }, stop_reason: "end", usage: { input_tokens: 0, output_tokens: 0, cost_usd: null } }) };
    registry = withPlugin(registry, "llm", "fake-llm", () => llm);
    const { runners: _r, llms: _l, ...rest } = loaded.plugins;
    return { ...loaded, registry, plugins: { ...rest, runner: "no-os-sandbox", sandbox: "fake-sandbox", llm: "fake-llm" } };
  }

  /** The loaded config with the key set (or `absent`) over a runner with no OS sandbox. */
  async function loadedWith(o: { absent?: boolean } = {}): Promise<{ loaded: Loaded; inner: FakeRunner; dir: string }> {
    const { dir, outside } = root();
    rewrite(dir, o.absent ? {} : { extra_deny_paths: [join(outside, "private")] });
    const inner = new FakeRunner({ implement: () => ({}), review: () => ({}), triage: () => ({ output: { found: "" } }) });
    const loaded = noOsSandbox(await load(dir), inner);
    mkdirSync(dirname(loaded.secretsFile), { recursive: true });
    writeFileSync(loaded.secretsFile, "", { mode: 0o600 }); // an empty secret file: the scanner and canary read it
    return { loaded, inner, dir };
  }

  it("the shared wrapper probes the selected runner chain: a runner with no OS sandbox is refused", async () => {
    const { loaded, inner } = await loadedWith();
    const r = await extraDenyRunner(loaded, inner).run(spec());
    expect(r.error).toMatch(new RegExp(`^${OS_SANDBOX_REQUIRED}: .*the no-os-sandbox runner has no OS sandbox`));
    expect(inner.specs).toEqual([]);
  });

  it("a golden run is refused before it starts, and runs with the key absent", async () => {
    const { loaded, inner } = await loadedWith();
    const parts = await buildGoldenRunDeps(new Plugins(loaded), loaded);
    expect((await parts.runner.run({ ...spec(), role: "review", work_item_id: "wi_x" } as AgentRunSpec)).error).toMatch(new RegExp(`^${OS_SANDBOX_REQUIRED}: `));
    expect(inner.specs).toEqual([]);
    const absent = await loadedWith({ absent: true });
    const open = await buildGoldenRunDeps(new Plugins(absent.loaded), absent.loaded);
    await open.runner.run({ ...spec(), role: "review", work_item_id: "wi_x" } as AgentRunSpec);
    expect(absent.inner.specs).toHaveLength(1);
  });

  it("a canary run is refused before it starts", async () => {
    const { loaded, inner } = await loadedWith();
    const report = await runCanary(loaded);
    expect(report.agent_status).toMatch(new RegExp(`^failed:${OS_SANDBOX_REQUIRED}: `));
    expect(report.passed).toBe(false);
    expect(inner.specs).toEqual([]);
  });

  it("a skill-eval run is refused before it starts, and runs with the key absent", async () => {
    const owner = "local:owner" as UserId;
    /** One skill-eval run of a one-case suite; the inner runner's calls. */
    const evalRun = async (o: { absent?: boolean }): Promise<number> => {
      const { loaded, inner, dir } = await loadedWith(o);
      const { store } = await newStore();
      await store.createSkillEvalSuite({ id: "s1", skill_ref: "skills/tests-first", title: "Tests first", created_by: owner });
      await store.addSkillEvalCase({ id: "c1", suite_id: "s1", input: "do it", expected: ["a"] });
      mkdirSync(join(dir, "skills", "tests-first"), { recursive: true });
      for (const f of ["skill-judge.md", "skill-judge-pairwise.md"]) writeFileSync(join(dir, "prompts", f), readFileSync(join(REPO_ROOT, "prompts", f)));
      writeFileSync(join(dir, "skills", "tests-first", "SKILL.md"), "---\nname: tests-first\ndescription: d\n---\nWrite the test first.");
      await skillEvalRun(store, loaded, { skill: "skills/tests-first", created_by: owner, signal: new AbortController().signal });
      return inner.specs.length;
    };
    expect(await evalRun({ absent: true })).toBeGreaterThan(0);
    expect(await evalRun({})).toBe(0);
  });

  it("the worker fails a refused run with os_sandbox_required, not retried", async () => {
    const f = await pipeline({ implement: () => ({ status: "failed", error: `${OS_SANDBOX_REQUIRED}: extra_deny_paths is set and the OS sandbox is not available (x); the run was not started` }) });
    const it = await f.submit();
    await f.step();
    const [run] = await f.runs(it, "implement");
    expect(run!.outcome).toMatchObject({ error_code: OS_SANDBOX_REQUIRED });
    expect(f.agentCalls("implement")).toBe(1);
  });
});
