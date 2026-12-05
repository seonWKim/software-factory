import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Loaded, extraDenyRunner, loadConfig } from "../src/load-config.js";
import { TOP_LEVEL_KEYS } from "../src/config-keys.js";
import { coordinatorAgent } from "../src/coordinator/agent.js";
import { FILE_ONLY_KEYS, editConfigFile } from "../src/core/config-writer.js";
import { EXTRA_DENY_PATHS_KEY, OS_SANDBOX_REQUIRED, osSandboxRunner } from "../src/core/extra-deny-paths.js";
import { keyRefusal } from "../src/core/settings.js"; import { PROJECT_SETTABLE_KEYS, SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import { Glob, Grep, Read } from "../src/worker/tools/index.js";
import { type ToolContext } from "../src/shared/tools/types.js";
import { guardPolicy } from "../src/shared/tools/policy.js";
import type { WorkItem } from "../src/shared/types.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { buildHarnessSettings } from "../src/impl/runner/claude-code-runner.js";
import { RoutedScheduleAction } from "../src/impl/schedule-action/routed-action.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { Plugins } from "../src/plugin-set.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import { READ_TOOLS } from "../src/worker/index.js";
import { agentAction } from "../src/controller/units/schedule/plugins/agent/agent-action.js";
import { FakeRunner, FakeSandbox } from "./helpers/fakes/runner.js";
import { pipeline } from "./helpers/harness.js";
import { buildGoldenRunDeps } from "../src/golden.js";
import { runCanary } from "../src/canary.js";
import { skillEvalRun } from "../src/skill-evals.js";
import { withPlugin } from "../src/plugins.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

// `extra_deny_paths` (design 05-sandbox.md): the owner's extra folders, appended to the one loaded `deny_paths` list
// at load, refused when unsafe, enforced wherever the list is, and a run refused when no OS sandbox enforces it.

const REPO_ROOT = join(import.meta.dirname, "..");
const { toolchain: _realToolchain, ...REAL } = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
const CANARY = "CANARY-e3b1-do-not-read";

afterEach(() => vi.unstubAllEnvs());

/** A code root with the real config plus `extra`, a fake HOME, and `outside`: a folder next to the project. */
function root(extra: Record<string, unknown> = {}): { dir: string; home: string; outside: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-extra-deny-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "sf-extra-deny-home-"))); // apart from the repo, which an entry may not overlap
  vi.stubEnv("HOME", home);
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(home, ".config", "software-factory", ".env"));
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), "Do it.");
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs", ...extra }));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "sf-extra-deny-outside-")));
  return { dir, home, outside };
}

/** Rewrites the root's config with `extra`. */
function rewrite(dir: string, extra: Record<string, unknown>): void {
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs", ...extra }));
}

const load = (dir: string) => loadConfig(dir, { platform: "linux" });

/** `outside/private/canary.txt`, a link to the folder and a link to the file elsewhere in `outside`. */
function plantCanary(outside: string): { priv: string; file: string; dirLink: string; fileLink: string } {
  const priv = join(outside, "private");
  mkdirSync(priv, { recursive: true });
  const file = join(priv, "canary.txt");
  writeFileSync(file, `${CANARY}\n`);
  const dirLink = join(outside, "link");
  const fileLink = join(outside, "canary-link.txt");
  symlinkSync(priv, dirLink);
  symlinkSync(file, fileLink);
  return { priv, file, dirLink, fileLink };
}

/** Whether this host can apply a Seatbelt profile here (a nested sandbox cannot). */
function seatbeltWorks(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Every channel that returned the canary's content with `deny_paths`: Read, Glob and Grep (through the folder,
 * a folder link and a file link), and Bash as the OS sandbox runs it: the harness's denyRead and Read rules, and
 * where this host can apply Seatbelt, a shell reading through a link and from a child process.
 */
async function leaks(deny_paths: readonly string[], c: ReturnType<typeof plantCanary>, outside: string): Promise<string[]> {
  const ctx: ToolContext = {
    sandbox: new NoOpSandbox(outside),
    handle: { id: "sbx_canary", workdir: outside, base_sha: "" },
    policy: guardPolicy({ workdir: outside, deny_paths, writable_paths: [], env_allowlist: {} }),
  };
  const got: string[] = [];
  const has = (r: { ok: boolean; content?: string }, needle: string) => r.ok && (r.content ?? "").includes(needle);
  for (const p of [c.file, join(c.dirLink, "canary.txt"), c.fileLink]) if (has(await Read.run({ file_path: p }, ctx), CANARY)) got.push(`Read ${p}`);
  for (const p of [c.priv, c.dirLink]) if (has(await Glob.run({ pattern: "**/*.txt", path: p }, ctx), "canary.txt")) got.push(`Glob ${p}`);
  if (has(await Glob.run({ pattern: "**/canary*", path: outside }, ctx), "private/canary.txt")) got.push("Glob outside");
  for (const p of [c.priv, c.dirLink, outside]) if (has(await Grep.run({ pattern: "CANARY-e3b1", path: p }, ctx), "canary")) got.push(`Grep ${p}`);
  const s = buildHarnessSettings({ deny_paths, writable_paths: [] }, outside) as { permissions: { deny: string[] }; sandbox: { filesystem: { denyRead: string[] } } };
  if (!s.sandbox.filesystem.denyRead.includes(c.priv)) got.push("Bash: the OS sandbox's denyRead lacks the folder");
  if (!s.permissions.deny.includes(`Read(/${c.priv}/**)`)) got.push("native Read: no deny rule for the folder");
  if (seatbeltWorks()) {
    const profile = `(version 1)(allow default)${s.sandbox.filesystem.denyRead.map((d) => `(deny file-read* (subpath "${d}"))`).join("")}`;
    let out = "";
    try {
      out = execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", `cat link/canary.txt canary-link.txt; /bin/sh -c 'cat private/canary.txt'`], { cwd: outside, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (err) {
      out = String((err as { stdout?: string }).stdout ?? "");
    }
    if (out.includes(CANARY)) got.push("Bash through a link or a child process");
  }
  return got;
}

describe("the canary in an extra denied folder", () => {
  it("Read, Glob, Grep and Bash (through a link and from a child process) never return it with the key set", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    rewrite(dir, { extra_deny_paths: [c.priv] });
    const { config } = await load(dir);
    expect(await leaks(config.deny_paths, c, outside)).toEqual([]);
  });

  it("the same check finds the canary on every channel when the key is removed", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    const { config } = await load(dir);
    const got = await leaks(config.deny_paths, c, outside);
    for (const channel of ["Read", "Glob", "Grep", "Bash", "native Read"]) expect(got.some((g) => g.startsWith(channel)), channel).toBe(true);
  });
});

describe("the loaded deny_paths", () => {
  it("is today's list exactly when the key is absent", async () => {
    const { dir, home } = root();
    const state = join(dir, "state");
    expect((await load(dir)).config.deny_paths).toEqual([
      join(home, ".config", "software-factory"),
      join(state, "db"), join(state, "storage"), join(state, "test-mysql.url"), join(state, "passport.key"),
      join(home, ".ssh"), join(home, ".aws"), join(home, ".config", "gh"), join(home, ".claude"), join(home, ".gitconfig"),
      join(home, ".git-credentials"), join(home, ".netrc"), join(home, ".my.cnf"), join(home, ".mylogin.cnf"), join(home, ".gnupg"),
      join(home, "Library", "Application Support", "software-factory"),
    ]);
  });

  it("keeps every built-in entry first and appends the extra entries after them (~/ is HOME)", async () => {
    const { dir, home, outside } = root();
    const builtIn = (await load(dir)).config.deny_paths;
    rewrite(dir, { extra_deny_paths: ["~/personal", join(outside, "notes")] });
    const deny = (await load(dir)).config.deny_paths;
    expect(deny.slice(0, builtIn.length)).toEqual(builtIn);
    expect(deny.slice(builtIn.length)).toEqual([join(home, "personal"), join(outside, "notes")]);
  });

  it("loads an entry naming a folder that does not exist yet, and denies it once it appears", async () => {
    const { dir, outside } = root();
    const later = join(outside, "not-yet", "private");
    rewrite(dir, { extra_deny_paths: [later] });
    const { config } = await load(dir);
    expect(config.deny_paths).toContain(later);
    mkdirSync(later, { recursive: true });
    writeFileSync(join(later, "canary.txt"), CANARY);
    const ctx: ToolContext = {
      sandbox: new NoOpSandbox(outside), handle: { id: "sbx_later", workdir: outside, base_sha: "" },
      policy: guardPolicy({ workdir: outside, deny_paths: config.deny_paths, writable_paths: [], env_allowlist: {} }),
    };
    expect(await Read.run({ file_path: join(later, "canary.txt") }, ctx)).toMatchObject({ ok: false });
  });

  it("adds an entry's symlink-resolved form too, so the OS sandbox denies the real folder", async () => {
    const { dir, outside } = root();
    const c = plantCanary(outside);
    rewrite(dir, { extra_deny_paths: [c.dirLink] });
    const deny = (await load(dir)).config.deny_paths;
    expect(deny).toContain(c.dirLink);
    expect(deny).toContain(c.priv);
  });
});

describe("refused entries", () => {
  const refused = async (entries: unknown, at: (r: ReturnType<typeof root>) => unknown = () => entries) => {
    const r = root();
    rewrite(r.dir, { extra_deny_paths: at(r) });
    return { r, err: load(r.dir) };
  };

  it("a relative entry fails loading, naming the key and the entry", async () => {
    const { err } = await refused(["private/notes"]);
    await expect(err).rejects.toThrow(/extra_deny_paths\[0\] "private\/notes" is relative/);
  });

  it("an entry with a glob fails loading", async () => {
    for (const g of ["/srv/*", "/srv/a?", "/srv/[ab]", "/srv/{a,b}"]) {
      const { err } = await refused([g]);
      await expect(err, g).rejects.toThrow(/extra_deny_paths\[0\] .* has a glob/);
    }
  });

  it("/ and the home folder fail loading", async () => {
    await expect((await refused(["/"])).err).rejects.toThrow(/extra_deny_paths\[0\] "\/" is \//);
    await expect((await refused(["~"])).err).rejects.toThrow(/is the home folder/);
    await expect((await refused(["~/"])).err).rejects.toThrow(/is the home folder/);
    await expect((await refused(null, (r) => [r.home])).err).rejects.toThrow(/is the home folder/);
  });

  it("an entry overlapping the repo, the run folders, the state folder or a toolchain cache fails, naming both paths", async () => {
    const cases: [string, (r: ReturnType<typeof root>) => { entry: string; kept: string }][] = [
      ["repo inside the entry", (r) => ({ entry: join(r.dir, ".."), kept: r.dir })],
      ["entry inside the repo", (r) => ({ entry: join(r.dir, "src"), kept: r.dir })],
      ["run folders", (r) => ({ entry: join(r.dir, "runs", "x"), kept: join(r.dir, "runs") })],
      ["state folder", (r) => ({ entry: join(r.dir, "state"), kept: join(r.dir, "state") })],
    ];
    for (const [name, make] of cases) {
      const r = root();
      const { entry, kept } = make(r);
      rewrite(r.dir, { extra_deny_paths: [entry] });
      await expect(load(r.dir), name).rejects.toThrow(new RegExp(`extra_deny_paths\\[0\\].*overlaps the .*${kept.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
    }
    const r = root();
    const cache = join(r.outside, "gradle", "caches");
    rewrite(r.dir, { toolchain: { caches: [cache] }, extra_deny_paths: [join(r.outside, "gradle")] });
    await expect(load(r.dir)).rejects.toThrow(`overlaps the toolchain cache ${cache}`);
  });

  it("resolves symlinks before the overlap check, in either direction", async () => {
    const r = root();
    // The entry is a link into the repo.
    symlinkSync(r.dir, join(r.outside, "repo-link"));
    rewrite(r.dir, { extra_deny_paths: [join(r.outside, "repo-link", "src")] });
    await expect(load(r.dir)).rejects.toThrow(`overlaps the repo path ${r.dir}`);
    // A toolchain cache is a link into the entry.
    const priv = join(r.outside, "private");
    mkdirSync(join(priv, "cache"), { recursive: true });
    symlinkSync(join(priv, "cache"), join(r.outside, "cache-link"));
    rewrite(r.dir, { toolchain: { caches: [join(r.outside, "cache-link")] }, extra_deny_paths: [priv] });
    await expect(load(r.dir)).rejects.toThrow(new RegExp(`${EXTRA_DENY_PATHS_KEY}\\[0\\].*${priv}.*overlaps the toolchain cache`));
  });
});

describe("every consumer of deny_paths", () => {
  it("the triage, implement and review runs get the extra entries from the loaded list", async () => {
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    const { config } = await load(dir);
    const f = await pipeline({ config: { deny_paths: config.deny_paths } });
    await f.submit();
    await f.step();
    for (const role of ["triage", "implement", "review"] as const) {
      const spec = f.runner.specs.find((s) => s.role === role);
      expect(spec?.deny_paths, role).toEqual(config.deny_paths);
      expect(spec?.deny_paths, role).toContain(join(outside, "private"));
    }
  });

  it("a schedule's agent and the coordinator agent get the extra entries from the loaded list", async () => {
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    const loaded = await load(dir);
    const runner = new FakeRunner({ triage: () => ({ output: { actions: [] } }) });
    const scanner = new PatternEgressScanner(async () => []);
    const routed = new RoutedScheduleAction({ loaded, store: {} as never, runner, sandbox: new FakeSandbox(), tools: READ_TOOLS, scanner, project: "p", routes: { agent: agentAction } } as never);
    await (routed as unknown as { ask: (s: unknown, at: string, i: { prompt: string }) => Promise<unknown> }).ask({ id: "sch_a" }, "2026-12-01T00:00:00.000Z", { prompt: "look" });
    const agent = coordinatorAgent({ runner, sandbox: new FakeSandbox(), scanner, storage: null, tools: READ_TOOLS, config: loaded.config, prompt: async () => "decide" });
    await agent({ cycle_id: "cy_1", items: [] as WorkItem[] } as never);
    expect(runner.specs.map((s) => s.work_item_id)).toEqual(["schedule:sch_a", "coordinator:cy_1"]);
    for (const spec of runner.specs) expect(spec.deny_paths).toEqual(loaded.config.deny_paths);
    expect(runner.specs.every((s) => s.deny_paths.includes(join(outside, "private")))).toBe(true);
  });
});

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

describe("where the key can be set", () => {
  it("is a top-level key, so a config with it loads without an unknown-key error", async () => {
    expect(TOP_LEVEL_KEYS).toContain(EXTRA_DENY_PATHS_KEY);
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    await expect(load(dir)).resolves.toBeDefined();
  });

  it("is not settable from the settings command, the dashboard or chat, and the config writer refuses it", async () => {
    expect(keyRefusal(EXTRA_DENY_PATHS_KEY)).not.toBeNull();
    expect(SETTABLE_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    expect(PROJECT_SETTABLE_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    expect(FILE_ONLY_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    const r = await editConfigFile({} as never, { key: EXTRA_DENY_PATHS_KEY, value: JSON.stringify(["/srv/private"]), confirm: true });
    expect(r).toMatchObject({ ok: false, refusal: expect.stringContaining(`${EXTRA_DENY_PATHS_KEY} is not a file-only key`) });
  });
});
