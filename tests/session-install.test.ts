import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { Sessions, WAIT_POLL_MS } from "../src/core/session.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeAuth, FakeIssues, FakeSandbox, FakeSessionPassports, MemorySessionFiles } from "./helpers/fakes/runner.js";
import { alice, cleanScanner, config, silent, waitFor } from "./helpers/fakes/config.js";
import type { SourceRef } from "../src/shared/types.js";
import { claimNext } from "./helpers/bus-claim.js";
import { git } from "./helpers/git-fixture.js";
import { issue, newStore, system } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// `factory interactive start` prepares the run folder's dependencies as a worker's run folder does (installStep and the
// run-side install cache, design 05-interactive-sessions): before the first finish, and not again on a busy-wait retry.

const DEP = "left-pad";
/** An install with no network: writes node_modules/<dep>/ the way a package manager would. */
const INSTALL = ["sh", "-c", `mkdir -p node_modules/${DEP} && echo '{}' > node_modules/${DEP}/package.json`];

async function localItem(store: Awaited<ReturnType<typeof newStore>>["store"], source: SourceRef = { type: "local", id: "local:1", link: "" }) {
  const { item } = await store.createWorkItem({ ...issue(1), source } as never, system);
  const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: ["src/a/"], tier: 2, done_criteria: ["x"] } });
  expect(r.ok).toBe(true);
  return item;
}

async function real(install: string[]) {
  const root = tempDir("sf-session-install-", { real: true });
  const repo = join(root, "repo");
  git(root, "init", "--quiet", "-b", "main", repo);
  mkdirSync(join(repo, "src/a"), { recursive: true });
  writeFileSync(join(repo, "src/a/x.ts"), "a\n");
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "init");
  const cfg: FactoryConfig = { ...config, repo: { ...config.repo, path: repo, install_command: install, test_command: ["sh", "-c", "exit 0"] } };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const sandbox = new NoOpSandbox(join(root, "wt"), undefined, undefined, { local: true });
  const broker = new FakeBroker();
  broker.tools = broker.tools.filter((t) => t.name === STORE_BRANCH);
  broker.toForge = false;
  const install_cache = join(root, "run-deps");
  const s = new Sessions({
    store, sandbox, broker: new FakeBroker(), scanner: cleanScanner, auth: new FakeAuth(), clock, config: cfg, log: silent,
    files: new MemorySessionFiles(), issues: new FakeIssues({}), toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(), local: { broker, sandbox }, install_cache,
  });
  const item = await localItem(store);
  return { s, store, item, install_cache, root };
}

describe("interactive start installs dependencies", () => {
  it("has the dependency in the run folder after start, before finish, and stores a cache entry", async () => {
    const h = await real(INSTALL);
    const started = await h.s.start({ target: h.item.id, person: alice });
    expect(started.ok).toBe(true);
    expect(existsSync(join(started.file!.folder.workdir, "node_modules", DEP, "package.json"))).toBe(true);
    expect(readdirSync(h.install_cache).filter((n) => !n.startsWith(".tmp-"))).toHaveLength(1);
  });

  it("clones the cached node_modules into the next run folder without running the install command", async () => {
    const h = await real(INSTALL);
    expect((await h.s.start({ target: h.item.id, person: alice })).ok).toBe(true);
    const second = await real(["sh", "-c", "exit 1"]);
    const entry = readdirSync(h.install_cache).find((n) => !n.startsWith(".tmp-"))!;
    mkdirSync(second.install_cache, { recursive: true });
    cpSync(join(h.install_cache, entry), join(second.install_cache, entry), { recursive: true });
    const started = await second.s.start({ target: second.item.id, person: alice });
    expect(started.ok).toBe(true);
    expect(existsSync(join(started.file!.folder.workdir, "node_modules", DEP, "package.json"))).toBe(true);
  });
});

describe("a failed install at start", () => {
  it("refuses the start, removes the run folder and leaves no run or reservation", async () => {
    const store = (await newStore(new FakeClock())).store;
    const clock = new FakeClock();
    const sandbox = new FakeSandbox();
    const failing = ["sh", "-c", "exit 3"];
    sandbox.exits[failing.join(" ")] = 3;
    const files = new MemorySessionFiles();
    const s = new Sessions({
      store, sandbox, broker: new FakeBroker(), scanner: cleanScanner, auth: new FakeAuth(), clock, config: { ...config, repo: { ...config.repo, install_command: failing }, coordination: DEFAULT_COORDINATION },
      log: silent, files, issues: new FakeIssues({}), toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(),
    });
    const item = await localItem(store, issue(1).source);
    const r = await s.start({ target: item.id, person: alice });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("sh -c exit 3");
    expect(r.lines.join("\n")).toContain("exited 3");
    expect(sandbox.live.size).toBe(0);
    expect(sandbox.destroyedIds).toHaveLength(1);
    expect(await store.listRuns(item.id)).toEqual([]);
    expect(await store.getReservation(item.id)).toBeNull();
    expect(files.files.size).toBe(0);
  });
});

describe("a busy-wait retry", () => {
  it("reuses the kept run folder and does not install again", async () => {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const sandbox = new FakeSandbox();
    sandbox.changedFiles = ["src/a/x.ts"];
    const marker = ["sh", "-c", "echo installing"];
    const s = new Sessions({
      store, sandbox, broker: new FakeBroker(), scanner: cleanScanner, auth: new FakeAuth(), clock, config: { ...config, repo: { ...config.repo, install_command: marker }, coordination: { ...DEFAULT_COORDINATION, max_cost: 1 } },
      log: silent, files: new MemorySessionFiles(), issues: new FakeIssues({}), toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(),
    });
    const { item: other } = await store.createWorkItem({ ...issue(2), title: "Item 2" }, system);
    const o = await store.transition({ id: other.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: ["src/a/x.ts"], tier: 2, done_criteria: ["x"] } });
    if (!o.ok) throw new Error(o.reason);
    await store.transition({ id: other.id, expected_version: o.item.version, actor: system, reason: "x", patch: {}, enqueue: { kind: "implement", idempotency_key: "i2" } });
    const run = (await claimNext(store, clock, "w1" as never, ["implement"]))!;
    const { item } = await store.createWorkItem({ ...issue(1) }, system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    let sleeps = 0;
    const sleep = clock.sleep.bind(clock);
    clock.sleep = (ms, signal) => (sleeps++, sleep(ms, signal));
    const spec = JSON.stringify({
      in_short: "AS-IS: a.\nTO-BE: b.", problem: "Fix", done_criteria: ["ok"], desired_output: "a PR", scope: "a", allowed_paths: ["src/a/"],
      files_to_change: ["src/a/x.ts"], tier: 2, tier_reason: "small", estimated_lines: 20, estimated_files: 1,
    });
    const p = s.start({ target: item.id, person: alice, spec, wait: true });
    await waitFor(() => sleeps >= 1, "first sleep");
    for (let n = 2; n <= 3; n++) {
      clock.advance(WAIT_POLL_MS);
      await waitFor(() => sleeps >= n, `sleep ${n}`);
    }
    expect(sandbox.created).toHaveLength(1);
    await store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "x", detail: "", infra: false });
    clock.advance(WAIT_POLL_MS);
    expect((await p).ok).toBe(true);
    expect(sandbox.commands.filter((c) => c === marker.join(" "))).toHaveLength(1);
  });
});
