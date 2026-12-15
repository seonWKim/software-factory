import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { UserId, WorkerId } from "../src/shared/types.js";
import type { WorkerDeps } from "../src/core/worker-deps.js";
import type { EgressScanner } from "../src/shared/egress-scanner.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { Worker } from "../src/worker/index.js";
import { WORKER_KINDS } from "../src/core/settings.js";
import { loadRunKinds } from "../src/worker/run-kind.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

// The restart run kind (design 04-gate-commands, restart): `repo.restart_command` on the host through the worker's
// process runner (a fake here), in the base checkout, no folder, no agent. Its result is data, never a run failure.

/** Flags any text with "SECRET" in it. */
const flagging: EgressScanner = {
  async scan(channel, content) {
    return content.includes("SECRET") ? { clean: false, findings: [{ rule: "test_rule", channel }] } : { clean: true };
  },
};

async function oneRestart(o: { repo?: Partial<FactoryConfig["repo"]>; exec?: WorkerDeps["host_exec"] | null; scanner?: EgressScanner }) {
  const { store, clock } = await newStore();
  const cfg: FactoryConfig = { ...config, repo: { ...config.repo, restart_command: ["bin/restart"], ...o.repo } };
  const { item } = await store.createWorkItem(
    { source: { type: "local", id: "local-1", link: "local:local-1" }, requester_id: "local:me" as UserId, project: PROJECT_KEY, problem: "p", resources: [] },
    { kind: "system", id: "system:test" },
    { enqueue: { kind: "restart", idempotency_key: "restart:app-1" } },
  );
  const sandbox = new FakeSandbox();
  const runner = new FakeRunner({});
  const exec = o.exec === null ? {} : { host_exec: o.exec ?? (async () => ({ exit_code: 0, signal: null, stdout: "ok\n", stderr: "", timed_out: false })) };
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox, runner, broker: new FakeBroker(), storage: new MemoryStorage(),
    clock, config: cfg, prompts, log: silent, scanner: o.scanner ?? cleanScanner, toolEnv: {}, awake: new NoKeepAwake(), ...exec,
  });
  // The health check waits on the injected clock: move it while the tick runs.
  let done = false;
  const ticked = requestThenTick(store, clock, () => worker.tick()).finally(() => { done = true; });
  while (!done) { await new Promise((r) => setImmediate(r)); clock.advance(1_000); }
  expect(await ticked).toBe(true);
  const [run] = await store.listRuns(item.id);
  return { run: run!, sandbox, runner, clock };
}

type Exec = NonNullable<WorkerDeps["host_exec"]>;
type Call = { cmd: readonly string[]; cwd: string; env: Readonly<Record<string, string>>; timeout_ms: number; at: number };

/** A host exec that records each call; `bin/restart` exits 0, the health check exits with `health(n)` on its nth call. */
function recording(health: (n: number) => { exit_code: number; out: string }) {
  const calls: Call[] = [];
  let checks = 0;
  let now = () => 0;
  const exec: Exec = async (cmd, opts) => {
    calls.push({ cmd, cwd: opts.cwd, env: opts.env, timeout_ms: opts.timeout_ms, at: now() });
    if (cmd[0] === "bin/restart") return { exit_code: 0, signal: null, stdout: "restarted\n", stderr: "", timed_out: false };
    const h = health(++checks);
    return { exit_code: h.exit_code, signal: null, stdout: h.out, stderr: "", timed_out: false };
  };
  return { exec, calls, setNow: (f: () => number) => { now = f; } };
}

describe("the restart run", () => {
  it("is a run kind every worker claims, with its run file", async () => {
    expect(WORKER_KINDS).toContain("restart");
    expect((await loadRunKinds()).get("restart")).toMatchObject({ name: "restart", folder: false });
  });

  it("makes no run folder and starts no agent", async () => {
    const { run, sandbox, runner } = await oneRestart({});
    expect(run).toMatchObject({ status: "succeeded", outcome: { data: expect.objectContaining({ result: "ok", output_tail: "ok\n" }) } });
    expect(sandbox.created).toEqual([]);
    expect(runner.specs).toEqual([]);
  });

  it("withholds an output tail the egress scan flags, whole, and keeps how it ended", async () => {
    const exec: WorkerDeps["host_exec"] = async () => ({ exit_code: 1, signal: null, stdout: "token=SECRET\n", stderr: "", timed_out: false });
    const { run } = await oneRestart({ exec, scanner: flagging });
    expect(run.status).toBe("succeeded");
    expect(run.outcome?.status === "succeeded" && run.outcome.data).toMatchObject({ result: "failed", exit_code: 1, output_tail: null, output_withheld: true });
    expect(JSON.stringify(run.outcome)).not.toContain("SECRET");
  });

  it("a worker with no process runner fails the run with no_host_exec", async () => {
    const { run } = await oneRestart({ exec: null });
    expect(run).toMatchObject({ status: "failed", outcome: { error_code: "no_host_exec" } });
  });

  it("no repo.health_command: runs only the restart command, as before", async () => {
    const r = recording(() => ({ exit_code: 0, out: "" }));
    const { run } = await oneRestart({ exec: r.exec });
    expect(r.calls.map((c) => c.cmd)).toEqual([["bin/restart"]]);
    const data = run.outcome?.status === "succeeded" ? run.outcome.data : {};
    expect(data).toMatchObject({ result: "ok" });
    expect(data).not.toHaveProperty("health");
  });

  it("runs repo.health_command after the restart in repo.path with its env and timeout, retrying every 5 s until it exits 0", async () => {
    const r = recording((n) => (n < 3 ? { exit_code: 7, out: "connection refused\n" } : { exit_code: 0, out: "UP\n" }));
    const { store, clock } = await newStore();
    r.setNow(() => clock.now().getTime());
    const start = clock.now().getTime();
    const cfg = { ...config, repo: { ...config.repo, restart_command: ["bin/restart"], health_command: ["bin/health"] } };
    const { item } = await store.createWorkItem(
      { source: { type: "local", id: "local-1", link: "local:local-1" }, requester_id: "local:me" as UserId, project: PROJECT_KEY, problem: "p", resources: [] },
      { kind: "system", id: "system:test" },
      { enqueue: { kind: "restart", idempotency_key: "restart:app-1" } },
    );
    const worker = new Worker({
      id: "w1" as WorkerId, store, sandbox: new FakeSandbox(), runner: new FakeRunner({}), broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config: cfg, prompts, log: silent, scanner: cleanScanner, toolEnv: { PATH: "/bin" }, awake: new NoKeepAwake(), host_exec: r.exec,
    });
    let done = false;
    const ticked = requestThenTick(store, clock, () => worker.tick()).finally(() => { done = true; });
    while (!done) { await new Promise((res) => setImmediate(res)); clock.advance(1_000); }
    await ticked;
    const [run] = await store.listRuns(item.id);
    expect(r.calls.map((c) => c.cmd)).toEqual([["bin/restart"], ["bin/health"], ["bin/health"], ["bin/health"]]);
    for (const c of r.calls) expect(c).toMatchObject({ cwd: cfg.repo.path, env: { PATH: "/bin" } });
    for (const c of r.calls.slice(1)) expect(c.timeout_ms).toBeLessThanOrEqual(cfg.run_timeout_ms);
    const checks = r.calls.slice(1).map((c) => c.at - start);
    expect(checks[1]! - checks[0]!).toBe(5_000);
    expect(checks[2]! - checks[1]!).toBe(5_000);
    expect(run!.outcome?.status === "succeeded" && run!.outcome.data).toMatchObject({
      result: "ok", output_tail: "restarted\n", health: { result: "passed", command: ["bin/health"], exit_code: 0, output_tail: "UP\n" },
    });
  });

  it("a health check that never passes within run_timeout_ms fails the restart, with its last output tail, scanned", async () => {
    const r = recording(() => ({ exit_code: 1, out: "port 8080 in use token=SECRET\n" }));
    const { run } = await oneRestart({ exec: r.exec, repo: { health_command: ["bin/health"] }, scanner: flagging });
    const checks = r.calls.filter((c) => c.cmd[0] === "bin/health").length;
    expect(checks).toBeGreaterThan(1);
    expect(checks).toBeLessThanOrEqual(config.run_timeout_ms / 5_000 + 1);
    const data = run.outcome?.status === "succeeded" ? run.outcome.data : {};
    expect(data).toMatchObject({ result: "failed", exit_code: 0, health: { result: "failed", exit_code: 1, output_tail: null, output_withheld: true } });
    expect(JSON.stringify(run.outcome)).not.toContain("SECRET");
  });

  it("a health check's clean output tail is kept when it fails", async () => {
    const r = recording(() => ({ exit_code: 1, out: "port 8080 in use\n" }));
    const { run } = await oneRestart({ exec: r.exec, repo: { health_command: ["bin/health"] } });
    expect(run.outcome?.status === "succeeded" && run.outcome.data).toMatchObject({ result: "failed", health: { result: "failed", output_tail: "port 8080 in use\n" } });
  });

  it("a command removed from the config after the request runs nothing and says so", async () => {
    let ran = false;
    const { restart_command: _, ...repo } = { ...config.repo, restart_command: ["x"] };
    const { store, clock } = await newStore();
    const cfg: FactoryConfig = { ...config, repo };
    const { item } = await store.createWorkItem(
      { source: { type: "local", id: "local-1", link: "local:local-1" }, requester_id: "local:me" as UserId, project: PROJECT_KEY, problem: "p", resources: [] },
      { kind: "system", id: "system:test" },
      { enqueue: { kind: "restart", idempotency_key: "restart:app-1" } },
    );
    const worker = new Worker({
      id: "w1" as WorkerId, store, sandbox: new FakeSandbox(), runner: new FakeRunner({}), broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config: cfg, prompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
      host_exec: async () => { ran = true; return { exit_code: 0, signal: null, stdout: "", stderr: "", timed_out: false }; },
    });
    await requestThenTick(store, clock, () => worker.tick());
    const [run] = await store.listRuns(item.id);
    expect(ran).toBe(false);
    expect(run!.outcome?.status === "succeeded" && run!.outcome.data).toEqual(expect.objectContaining({ result: "not_set", command: null }));
  });
});
