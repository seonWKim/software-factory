// The harness (RFC 0023 R4): what wires the controller, the worker or the plugin REGISTRY over the fakes. Only a
// test that runs the whole loop or a registry imports it; a fake never does (tests/architecture/test-helper-reach.test.ts).
import type { FactoryConfig } from "../../src/shared/config-types.js";
import { expect } from "vitest";
import { DEFAULT_COORDINATION } from "../../src/core/coordination.js";
import type { CoordinationSettings } from "../../src/shared/stores/coordination.js";
import { Sessions } from "../../src/core/session.js";
import type { LocalRoute } from "../../src/core/worker-deps.js";
import type { Logger } from "../../src/shared/log.js";
import type { Run, RunKind, Tier, WorkItem, WorkItemId, WorkerId } from "../../src/shared/types.js";
import type { AgentRunResult, AgentRunSpec } from "../../src/shared/agent-runner.js";
import type { EgressScanner } from "../../src/shared/egress-scanner.js";
import type { NetworkProbe } from "../../src/interfaces/network-probe.js";
import { REGISTRY, type Registry, withPlugin } from "../../src/plugins.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { Worker } from "../../src/worker/index.js";
import { WorkerBus } from "../../src/worker/bus.js";
import { announce } from "../../src/outbound/index.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { issue, newStore, system } from "./store.js";
import { requestThenTick } from "./request-then-tick.js";
import { FakeBroker } from "./fakes/broker.js";
import { alice, cleanScanner, config, issueRef, mallory, prompts, recordingLog, silent, triageSpec } from "./fakes/config.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeAuth, FakeRunner, FakeSandbox, FakeSessionPassports, FakeIssues, MemoryStorage, MemorySessionFiles } from "./fakes/runner.js";
import { FakeSlackPollSource, FakeSource, FakeStreamSource } from "./fakes/source.js";

/** REGISTRY plus the test-only `fake-slack-poll` source. */
export function fakeSlackPollRegistry(base: Registry = REGISTRY, make: () => FakeSlackPollSource = () => new FakeSlackPollSource()): Registry {
  return withPlugin(base, "source", "fake-slack-poll", make);
}

/** REGISTRY plus the test-only `fake-stream` source. The only place fake-stream is wired. */
export function fakeStreamRegistry(base: Registry = REGISTRY, make: () => FakeStreamSource = () => new FakeStreamSource()): Registry {
  return withPlugin(base, "source", "fake-stream", make);
}

/**
 * The whole loop on fakes: a controller and two workers sharing one store, sandbox, broker and runner. Specs are
 * auto-approved (spec_gate_min_tier 3, triageSpec is tier 2), so implement and review follow triage at once.
 */
export async function pipeline(opts: {
  implement?: (spec: AgentRunSpec) => Partial<AgentRunResult> | Promise<Partial<AgentRunResult>>;
  config?: Partial<FactoryConfig>;
  scanner?: EgressScanner;
  /** The controller's network probe (design §5 Restarts); absent: none, so a network pause ends at its probe time. */
  network_probe?: NetworkProbe;
  /** Gives both workers one worker bus with outbound's announce, as compose does; absent: none, the controller announces. */
  worker_bus?: boolean;
} = {}) {
  const cfg: FactoryConfig = { ...config, dials: { spec_gate_min_tier: 3, auto_merge_max_tier: 0 }, ...opts.config };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const sandbox = new FakeSandbox();
  const broker = new FakeBroker();
  const forge = new FakeForge(source, broker.calls);
  const runner = new FakeRunner({
    triage: () => ({ output: triageSpec }),
    implement: opts.implement ?? (() => ({ output: { summary: "the summary", next_steps: "the next steps" } })),
    review: () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const log = recordingLog();
  const scanner = opts.scanner ?? cleanScanner;
  const controller = new ControllerRole({
    store, source, forge, auth: new FakeAuth(), clock, config: cfg, log, scanner, repeated_failure_rule: false,
    ...(opts.network_probe ? { network_probe: opts.network_probe } : {}),
  });
  const workerBus = opts.worker_bus ? new WorkerBus({ db: store.db, consumerId: "w", announce }) : null;
  const worker = (id: string) =>
    new Worker({
      id: id as WorkerId, store, sandbox, runner, broker, storage: new MemoryStorage(),
      clock, config: cfg, prompts, log, scanner, toolEnv: {}, awake: new NoKeepAwake(), prRef: (pr) => forge.prRef(pr),
    }, workerBus ? { bus: workerBus } : {});
  const w1 = worker("w1");
  const w2 = worker("w2");
  let n = 0;
  const submit = async () => {
    n++;
    source.queue.push({ kind: "item_requested", source: issueRef(n), requester: alice, title: "t", body: "b" });
    await controller.tickIntake();
    return (await store.getWorkItemBySource("github_issue", issueRef(n).id))!;
  };
  /** Workers take what they may claim now; the controller applies every outcome. */
  const step = async () => {
    while ((await requestThenTick(store, clock, () => w1.tick())) || (await requestThenTick(store, clock, () => w2.tick()))) await controller.tickRuns();
    await controller.tickRuns();
  };
  const item = async (it: WorkItem) => (await store.getWorkItem(it.id))!;
  const runs = async (it: WorkItem, kind?: Run["kind"]) => (await store.listRuns(it.id)).filter((r) => !kind || r.kind === kind);
  const agentCalls = (role: AgentRunSpec["role"]) => runner.specs.filter((s) => s.role === role).length;
  return { config: cfg, clock, store, source, forge, sandbox, broker, runner, log, controller, w1, w2, workerBus, submit, step, item, runs, agentCalls };
}

// `factory session` (design §5, 2026-11-01) on fakes: sandbox, broker, auth and issues are fakes; the SQLite store
// and the controller are real.

export const SPEC = {
  in_short: "AS-IS: nothing.\nTO-BE: something.", problem: "Fix the widget", done_criteria: ["the widget works"], desired_output: "a PR",
  scope: "the widget only", allowed_paths: ["src/a/"], files_to_change: ["src/a/x.ts"], tier: 2, tier_reason: "small", estimated_lines: 20, estimated_files: 1,
};
export const SPEC_TEXT = JSON.stringify(SPEC);
/** A key-shaped string the leak scanner flags, built here so no such literal sits in the repository. */
export const AWS_SHAPED = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
export const W1 = "w1" as WorkerId;
/** max_cost 1: one shared ordinary file (1.0) holds, as every shared path did before the cost rule (design 05-dependencies, 2026-11-21). */
export const STRICT: CoordinationSettings = { ...DEFAULT_COORDINATION, max_cost: 1 };

/** `coordination`: the config's settings, STRICT unless given, so these tests reach a refusal with one shared file. */
export async function harness(
  { coordination = STRICT, config: base = config, ...o }: { local?: LocalRoute; config?: FactoryConfig; log?: Logger; coordination?: CoordinationSettings } = {},
) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const cfg: FactoryConfig = { ...base, coordination };
  const sandbox = new FakeSandbox();
  sandbox.changedFiles = ["src/a/x.ts"];
  const broker = new FakeBroker();
  const files = new MemorySessionFiles();
  const issues = new FakeIssues({ 7: { source: issueRef(7), title: "Session issue", body: "the body", author: mallory } });
  const deps = {
    store, sandbox, broker, scanner: cleanScanner, auth: new FakeAuth(), clock, config: cfg, log: silent, files, issues, toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(), ...o,
  };
  const sessions = new Sessions(deps);
  const source = new FakeSource();
  // Outbound's pushes and PR opens land in `broker.calls` under the broker tools' names (RFC 0015 M7), with no ctx.
  const forge = new FakeForge(source, broker.calls);
  const controller = new ControllerRole({ store, source, forge, auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner });
  /** The controller applies the finished run, then outbound delivers the push and the PR, and the controller applies that. */
  const deliver = async () => {
    await controller.tickRuns();
    await controller.tickOutbox();
  };
  /** A RUNNING item with an approved spec on `paths` and no run, as after `/approve` once its run ended. */
  const running = async (n: number, paths = ["src/a/"], tier: Tier = 2, extra: Partial<WorkItem> = {}) => {
    const { item } = await store.createWorkItem({ ...issue(n), title: `Item ${n}` }, system);
    const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: paths, tier, done_criteria: ["x"], ...extra } });
    if (!r.ok) throw new Error(r.reason);
    return r.item;
  };
  const enqueue = async (it: WorkItem, kind: RunKind, key: string) => {
    const cur = (await store.getWorkItem(it.id))!;
    await store.transition({ id: it.id, expected_version: cur.version, actor: system, reason: "x", patch: {}, enqueue: { kind, idempotency_key: key } });
  };
  const snapshot = async (id: WorkItemId) => JSON.stringify([await store.getWorkItem(id), await store.listRuns(id), await store.listStateChanges(id)]);
  const item = async (id: WorkItemId) => (await store.getWorkItem(id))!;
  const runs = async (id: WorkItemId, kind?: RunKind) => (await store.listRuns(id)).filter((r) => !kind || r.kind === kind);
  const start = (target: string, extra: { spec?: string; transcript?: string } = {}) => sessions.start({ target, person: alice, ...extra });
  return { clock, store, cfg, sandbox, broker, forge, source, files, issues, sessions, deps, controller, deliver, running, enqueue, snapshot, item, runs, start };
}
export type H = Awaited<ReturnType<typeof harness>>;
/** A harness with an open session on item #1 (`it0`, allowed `paths`); `file` is its local record. */
export async function started(paths = ["src/a/"], o: Parameters<typeof harness>[0] = {}) {
  const h = await harness(o);
  const it0 = await h.running(1, paths);
  const r = await h.start(it0.id);
  expect(r.ok).toBe(true);
  return { ...h, it0, file: r.file! };
}
