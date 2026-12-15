import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { Worker } from "../src/worker/index.js";
import type { Run, WorkItem, WorkerId } from "../src/shared/types.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { type AgentRunResult, PROVIDER_SETUP, STOP_CHECK_TIMED_OUT } from "../src/shared/agent-runner.js";
import { FAST_FAILURE_MS, SETUP_MISSING } from "../src/shared/policy.js";
import type { EgressScanner } from "../src/shared/egress-scanner.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore } from "./helpers/store.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeAuth, FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, config as baseConfig, gates, issueRef, prompts, recordingLog, settingsWith, triageSpec } from "./helpers/fakes/config.js";

// Design §5 Restarts: automatic retry with backoff, the rate-limit pause, infra vs task budgets.

type Outcome = Partial<AgentRunResult> | (() => never);
const BASE = baseConfig.retry_base_ms;
const MAX = baseConfig.retry_max_ms;

async function factory(opts: {
  triage?: () => Outcome;
  implement?: () => Outcome;
  review?: () => Outcome;
  config?: Partial<FactoryConfig>;
  scanner?: EgressScanner;
  modelCredential?: () => Promise<boolean>;
  repeatedFailureRule?: boolean;
}) {
  // spec_gate_min_tier 3: a tier-2 triage is auto-approved, so implement and review follow at once.
  const config: FactoryConfig = { ...baseConfig, dials: { spec_gate_min_tier: 3, auto_merge_max_tier: 0 }, ...opts.config };
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const call = (fn: (() => Outcome) | undefined, ok: Partial<AgentRunResult>) => () => {
    const r = fn?.() ?? ok;
    if (typeof r === "function") return r();
    return r;
  };
  const runner = new FakeRunner({
    triage: call(opts.triage, { output: triageSpec }),
    implement: call(opts.implement, { output: { summary: "s", next_steps: "n" } }),
    review: call(opts.review, { output: { verdict: "pass", tier: 2, findings: [], summary: "s" } }),
  });
  const log = recordingLog();
  const scanner = new PatternEgressScanner(async () => []);
  const controller = new ControllerRole({ store, source, forge: new FakeForge(), auth: new FakeAuth(), clock, config, log, scanner: opts.scanner ?? scanner , repeated_failure_rule: opts.repeatedFailureRule ?? false });
  const worker = (id: string) =>
    new Worker({
      id: id as WorkerId, store, sandbox: new FakeSandbox(), runner, broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config, prompts, log, scanner, toolEnv: {}, awake: new NoKeepAwake(), ...(opts.modelCredential ? { modelCredential: opts.modelCredential } : {}),
    });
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
  return { config, clock, store, source, runner, log, controller, w1, w2, submit, step, item, runs };
}

const failed = (): Outcome => ({ status: "failed", error: "boom", transcript: "agent said: the tests did not pass" });
const stopTimedOut: Outcome = { status: "failed", error: `${STOP_CHECK_TIMED_OUT}: the gate Stop check \`npm test\` ran past its 2400000 ms limit; it was stopped and its process group killed` };
const rateLimited = (reset_at?: string): Outcome => ({ status: "rate_limited", error: "usage limit", ...(reset_at ? { reset_at } : {}) });
const iso = (ms: number) => new Date(ms).toISOString();

describe("automatic retry", () => {
  it("triage, implement and review failures are each queued again with blocked_on none", async () => {
    for (const kind of ["triage", "implement", "review"] as const) {
      let fails = 1;
      const f = await factory({ [kind]: () => (fails-- > 0 ? failed() : undefined) } as never);
      const it0 = await f.submit();
      await f.step();
      const it1 = await f.item(it0);
      expect(it1.blocked_on).toBe("none");
      expect((await f.runs(it0, kind)).map((r) => r.status)).toEqual(["failed", "queued"]);
      f.clock.advance(BASE);
      await f.step();
      expect(await f.item(it0)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
    }
  });

  it("the next attempt is not claimed 1 ms before failure + retry_base_ms × 2^(attempt−1), by either worker, and is claimed at it", async () => {
    const f = await factory({ triage: failed, config: { settings: settingsWith({ max_attempts: 5 }) } });
    const it0 = await f.submit();
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Claimed (by w1, then by w2) exactly at the earliest start.
      expect(await requestThenTick(f.store, f.clock, () => (attempt % 2 ? f.w1 : f.w2).tick())).toBe(true);
      const failedAt = f.clock.now().getTime();
      await f.controller.tickRuns();
      const wait = BASE * 2 ** (attempt - 1);
      expect((await f.runs(it0)).at(-1)).toMatchObject({ status: "queued", not_before: iso(failedAt + wait) });
      f.clock.advance(wait - 1);
      expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(false);
      expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(false);
      f.clock.advance(1);
    }
    expect(await f.runs(it0)).toHaveLength(4);
  });

  it("the wait never exceeds retry_max_ms", async () => {
    const f = await factory({ triage: failed, config: { settings: settingsWith({ max_attempts: 40 }) } });
    const it0 = await f.submit();
    for (let i = 0; i < 12; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    await f.step();
    const all = await f.runs(it0);
    expect(all.length).toBe(14);
    const last = all.at(-1)!;
    const prev = all.at(-2)!;
    expect(Date.parse(last.not_before!) - Date.parse(prev.finished_at!)).toBe(MAX);
    expect(Math.max(...all.slice(1).map((r, i) => Date.parse(r.not_before!) - Date.parse(all[i]!.finished_at!)))).toBe(MAX);
  });

  it("a run whose lease expired gets the same backoff before it is claimed again", async () => {
    const f = await factory({});
    const it0 = await f.submit();
    const run = (await claimNext(f.store, f.clock, "gone", ["triage"], { lease_ms: f.config.lease_ms }))!;
    f.clock.advance(f.config.lease_ms + 1);
    await f.controller.tickReaper();
    const requeued = (await f.store.getRun(run.id))!;
    expect(requeued).toMatchObject({ status: "queued", not_before: iso(f.clock.now().getTime() + BASE) });
    f.clock.advance(BASE - 1);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(false);
    f.clock.advance(1);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(true);
    await f.controller.tickRuns();
    expect((await f.item(it0)).stage).toBe("RUNNING");
  });

  it("applying the same finished run twice creates one retry run", async () => {
    const f = await factory({ triage: failed });
    const it0 = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    const [done] = await f.store.listUnacknowledgedRuns(10);
    await Promise.all([f.controller.applyRun(done!), f.controller.applyRun(done!)]);
    await f.controller.applyRun(done!);
    const all = await f.runs(it0);
    expect(all).toHaveLength(2);
    expect(new Set(all.map((r) => r.idempotency_key)).size).toBe(2);
    expect(all[1]!.idempotency_key).toBe(`${all[0]!.idempotency_key}:a1`);
  });
});

describe("infra vs task failures", () => {
  const cases: [string, () => Outcome, number][] = [
    ["lease loss", () => ({ status: "aborted" }), 1],
    ["timeout", () => ({ status: "timed_out" }), 1],
    ["exception", () => () => { throw new Error("worker crashed"); }, 1],
    ["agent error", failed, 0],
    ["stop check timeout", () => stopTimedOut, 1],
    ["invalid output", () => ({ output: { nope: true } }), 0],
  ];
  for (const [name, outcome, restarts] of cases) {
    it(`${name}: restart_count + ${restarts}`, async () => {
      const f = await factory({ triage: outcome });
      const it0 = await f.submit();
      await f.step();
      expect(await f.item(it0)).toMatchObject({ restart_count: restarts, blocked_on: "none" });
    });
  }

  it("no commits does not count as a restart (and blocks on a human: it is deterministic)", async () => {
    const f = await factory({});
    const it0 = await f.submit();
    // FakeSandbox commits are per worker sandbox; make both report none.
    for (const w of [f.w1, f.w2]) ((w as unknown as { d: { sandbox: FakeSandbox } }).d.sandbox).commits = [];
    await f.step();
    expect((await f.runs(it0, "implement"))[0]!.outcome).toMatchObject({ error_code: "no_commits" });
    expect(await f.item(it0)).toMatchObject({ stage: "RUNNING", restart_count: 0, blocked_on: "human", blocked_reason: "run_failed:implement:no_commits" });
  });

  it("task failures stop at max_attempts with blocked_reason max_attempts", async () => {
    const f = await factory({ implement: failed });
    const it0 = await f.submit();
    for (let i = 0; i < 5; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    expect(await f.item(it0)).toMatchObject({ stage: "RUNNING", blocked_on: "human", blocked_reason: "max_attempts", restart_count: 0 });
    expect(await f.runs(it0, "implement")).toHaveLength(gates(f.config).max_attempts);
    const changes = (await f.store.listStateChanges(it0.id)).map((c) => c.reason);
    expect(changes.filter((r) => r === "run_retry_scheduled")).toHaveLength(2);
    expect(changes.at(-1)).toBe("max_attempts");
  });

  it("infra failures stop at max_restart with blocked_reason max_restart", async () => {
    const f = await factory({ review: () => ({ status: "timed_out" }), config: { settings: settingsWith({ max_attempts: 10 }), max_restart: 2 } });
    const it0 = await f.submit();
    for (let i = 0; i < 5; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    expect(await f.item(it0)).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "max_restart", restart_count: 2 });
    expect(await f.runs(it0, "review")).toHaveLength(2);
  });
});

describe("a Stop check timeout (design 04-pre-push-gates)", () => {
  it("is infra: retried with backoff toward max_restart, past max_attempts, and never held as a repeated failure", async () => {
    let clock: { advance(ms: number): void } | undefined;
    // Each run takes past FAST_FAILURE_MS, as a Stop check that ran out its limit does.
    const f = await factory({
      implement: () => (clock!.advance(FAST_FAILURE_MS), stopTimedOut), repeatedFailureRule: true,
      config: { settings: settingsWith({ max_attempts: 2 }), max_restart: 3 },
    });
    clock = f.clock;
    const it0 = await f.submit();
    for (let i = 0; i < 6; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    expect(await f.item(it0)).toMatchObject({ blocked_on: "human", blocked_reason: "max_restart", restart_count: 3 });
    const runs = await f.runs(it0, "implement");
    expect(runs.map((r) => r.outcome)).toEqual(Array(3).fill(expect.objectContaining({ error_code: STOP_CHECK_TIMED_OUT, infra: true })));
    expect((await f.store.listStateChanges(it0.id)).map((c) => c.reason).filter((r) => r === "run_retry_scheduled")).toHaveLength(2);
  });
});

describe("the last-attempt comment", () => {
  it("says what failed in plain words, with the error code and the output tail", async () => {
    const f = await factory({ triage: failed });
    const it0 = await f.submit();
    for (let i = 0; i < 3; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    expect((await f.item(it0)).blocked_reason).toBe("max_attempts");
    expect(f.source.comments).toHaveLength(1);
    const body = f.source.comments[0]!.body;
    expect(body).toContain("The Triage run failed 3 times");
    expect(body).toContain("`agent_failed`");
    expect(body).toContain("the agent exited with an error");
    expect(body).toContain("agent said: the tests did not pass");
    expect(body).toContain("`/retry`");
  });

  it("is not posted when the egress scanner blocks it; the item still blocks on a human", async () => {
    // The output tail holds a known secret value, so G5 blocks the whole comment.
    const f = await factory({ triage: failed, scanner: new PatternEgressScanner(async () => ["the tests did not pass"]) });
    const it0 = await f.submit();
    for (let i = 0; i < 3; i++) {
      await f.step();
      f.clock.advance(MAX);
    }
    expect(f.source.comments).toEqual([]);
    expect(await f.item(it0)).toMatchObject({ blocked_on: "human", blocked_reason: "max_attempts" });
    expect(f.log.lines.some((l) => l.msg.includes("egress scan"))).toBe(true);
  });
});

describe("rate limits", () => {
  it("are not attempts and do not add to restart_count; the retry starts at the reset time", async () => {
    let limits = 5;
    const reset = () => iso(f.clock.now().getTime() + 10 * 60_000);
    const f = await factory({ triage: () => (limits-- > 0 ? rateLimited(reset()) : undefined) as Outcome, config: { settings: settingsWith({ max_attempts: 1 }) } });
    const it0 = await f.submit();
    for (let i = 0; i < 5; i++) {
      await f.step();
      const next = (await f.runs(it0)).at(-1)!;
      expect(next).toMatchObject({ status: "queued", not_before: iso(f.clock.now().getTime() + 10 * 60_000) });
      expect(await f.item(it0)).toMatchObject({ blocked_on: "none", restart_count: 0 });
      f.clock.advance(10 * 60_000);
    }
    await f.step();
    expect(await f.item(it0)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending", restart_count: 0 });
  });

  it("pause every claim, for every work item and worker, until the reset time, and log once when work resumes", async () => {
    let limited = true;
    const f = await factory({ triage: () => (limited ? rateLimited(iso(f.clock.now().getTime() + 5 * 60_000)) : undefined) as Outcome });
    const a = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick()); // a's triage hits the limit
    limited = false;
    const b = await f.submit(); // another work item, queued now with no wait of its own
    await f.controller.tickRuns();
    f.clock.advance(5 * 60_000 - 1);
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(false);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(false);
    expect((await f.runs(b)).map((r) => r.status)).toEqual(["queued"]);
    f.clock.advance(1);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(true);
    await f.step();
    expect((await f.item(a)).stage).toBe("REVIEW");
    expect((await f.item(b)).stage).toBe("REVIEW");
    const lines = f.log.lines.filter((l) => l.msg.startsWith("rate limited"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.msg).toContain(`work resumes at ${iso(Date.parse("2026-01-01T00:00:00.000Z") + 5 * 60_000)}`);
  });

  it("with no reset time, the pause lasts retry_max_ms", async () => {
    let limited = true;
    const f = await factory({ triage: () => (limited ? rateLimited() : undefined) as Outcome });
    const a = await f.submit();
    const start = f.clock.now().getTime();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    limited = false;
    await f.controller.tickRuns();
    expect(await f.store.getClaimPause()).toBe(iso(start + MAX));
    expect((await f.runs(a)).at(-1)!.not_before).toBe(iso(start + MAX));
    f.clock.advance(MAX - 1);
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(false);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(false);
    f.clock.advance(1);
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(true);
  });
});

describe("setup_missing (design §5 Restarts, setup state)", () => {
  // Bug: a run whose runner finds no model credential is stored as a failure: it is retried, counted toward
  // max_restart or the repeated-failure rule, and its zero-token failures raise the alarm and the model_stall pause.
  it("a runner with no model credential after the claim puts the run back in the queue: no retry, no count, no failed run", async () => {
    let present = true;
    let missing = true;
    const f = await factory({
      triage: () => (missing ? () => { throw Object.assign(new Error("no model credential in the secret file"), { code: SETUP_MISSING }); } : undefined) as Outcome,
      modelCredential: async () => present,
    });
    const it0 = await f.submit();
    const [queued] = await f.runs(it0, "triage");
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true); // the check passed; the runner then found none (the credential went meanwhile)
    present = false;
    await f.step();
    expect(await f.runs(it0)).toMatchObject([{ id: queued!.id, status: "queued", outcome: null, paused_by: "system:setup_missing" }]);
    expect(await f.store.listRunsFinishedWithin(3_600_000)).toEqual([]);
    expect(await f.item(it0)).toMatchObject({ blocked_on: "none", restart_count: 0 });
    expect(await f.store.getClaimPause("model_credential")).not.toBeNull();

    present = true;
    missing = false;
    await f.step();
    expect(await f.store.getClaimPause("model_credential")).toBeNull();
    expect((await f.runs(it0, "triage")).map((r) => [r.id, r.status])).toEqual([[queued!.id, "succeeded"]]);
  });

  // Bug (issue 757): a missing credential failed each run as `exception`, which was retried (run_retry_scheduled),
  // and after a streak raised the zero_tokens alarm and the model_stall pause with its probe every 10 minutes.
  it("the issue's trace: one queued run with no outcome, no run_retry_scheduled, no zero_tokens alarm, no model_stall pause", async () => {
    let present = true;
    const f = await factory({
      // The runner reads the same secret file as the check: the credential went between the check and the read.
      triage: () => () => {
        present = false;
        throw Object.assign(new Error("no model credential in the secret file (docs/setup.md §3)"), { code: SETUP_MISSING });
      },
      modelCredential: async () => present,
    });
    const items = [await f.submit(), await f.submit()];
    for (let i = 0; i < 4; i++) {
      await f.step();
      await f.controller.tickAlarms();
      await f.controller.tickModelProbe();
      f.clock.advance(MAX);
    }
    const [first, second] = await Promise.all(items.map((it) => f.runs(it)));
    expect(first).toMatchObject([{ kind: "triage", status: "queued", outcome: null }]);
    expect(second).toMatchObject([{ kind: "triage", status: "queued", outcome: null }]);
    // Only the claim before the pause reaches the runner: no run is handed over twice, and one item's run never is.
    const handed = f.runner.specs.filter((s) => s.role === "triage").map((s) => s.work_item_id);
    expect(new Set(handed).size).toBe(handed.length);
    expect(items.filter((it) => handed.includes(it.id)).map((it) => it.id)).not.toEqual(items.map((it) => it.id));
    expect(await f.store.listRunsFinishedWithin(3_600_000)).toEqual([]);
    for (const it of items) {
      expect((await f.store.listStateChanges(it.id)).map((c) => c.reason)).not.toContain("run_retry_scheduled");
      expect(await f.item(it)).toMatchObject({ blocked_on: "none", restart_count: 0 });
    }
    expect((await f.store.listAlerts({ limit: 50 })).map((a) => a.pattern)).not.toContain("zero_tokens");
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    expect(await f.store.getClaimPause("model_credential")).not.toBeNull();
  });
});

describe("provider_setup", () => {
  const QUOTA = "openai-compatible: provider_setup: insufficient_quota (HTTP 429): You exceeded your current quota";
  const setup = (error = QUOTA): Outcome => ({ status: "failed", code: PROVIDER_SETUP, error, transcript: "a request, then a 429" });

  it("is not retried for any run kind: the item blocks on a human naming provider_setup, with one comment saying what to fix", async () => {
    for (const kind of ["triage", "implement", "review"] as const) {
      const f = await factory({ [kind]: setup } as never);
      const it0 = await f.submit();
      await f.step();
      f.clock.advance(MAX);
      await f.step();
      const [run, ...more] = await f.runs(it0, kind);
      expect(more).toEqual([]);
      expect(run!.outcome).toMatchObject({ status: "failed", error_code: PROVIDER_SETUP, infra: false });
      expect(run!.outcome?.status === "failed" && run!.outcome.detail).toContain("You exceeded your current quota");
      expect(await f.item(it0)).toMatchObject({ blocked_on: "human", blocked_reason: `run_failed:${kind}:${PROVIDER_SETUP}`, restart_count: 0 });
      expect(f.source.comments).toHaveLength(1);
      const body = f.source.comments[0]!.body;
      expect(body).toContain(`\`${PROVIDER_SETUP}\``);
      expect(body).toContain("You exceeded your current quota");
      expect(body).toMatch(/quota.*API key.*model/);
      expect(body).toContain("`/retry`");
    }
  });

  it("sets no claim pause and is not reported as rate_limited", async () => {
    const f = await factory({ triage: setup });
    const it0 = await f.submit();
    await f.step();
    expect(await f.store.getClaimPause()).toBeNull();
    expect(f.log.lines.some((l) => l.msg.startsWith("rate limited"))).toBe(false);
    const [run] = await f.runs(it0);
    expect(run!.outcome).not.toMatchObject({ error_code: "rate_limited" });
    // Another item is claimed at once.
    const b = await f.submit();
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    expect((await f.runs(b))[0]!.status).not.toBe("queued");
  });

  it("a provider message the egress scan flags keeps the code and drops the text", async () => {
    const key = `sk-ant-api03-${"B".repeat(40)}`;
    const f = await factory({ triage: () => setup(`openai-compatible: provider_setup: invalid_api_key (HTTP 401): Incorrect API key provided: ${key}`) });
    const it0 = await f.submit();
    await f.step();
    const [run] = await f.runs(it0);
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: PROVIDER_SETUP });
    expect(JSON.stringify(run!.outcome)).not.toContain(key);
    expect(await f.item(it0)).toMatchObject({ blocked_on: "human", blocked_reason: `run_failed:triage:${PROVIDER_SETUP}` });
    for (const c of f.source.comments) expect(c.body).not.toContain(key);
  });

  it("/retry runs it again", async () => {
    let fails = 1;
    const f = await factory({ triage: () => (fails-- > 0 ? setup() : undefined) as Outcome });
    const it0 = await f.submit();
    await f.step();
    f.source.queue.push({ kind: "retry_requested", source: it0.source, comment_id: "902", requester: alice });
    await f.controller.tickIntake();
    expect((await f.runs(it0)).at(-1)).toMatchObject({ status: "queued", not_before: null });
    await f.step();
    expect((await f.item(it0)).stage).toBe("REVIEW");
  });
});

describe("/retry", () => {
  it("on an item blocked at max_restart queues the run at once, ignoring any wait", async () => {
    let timeouts = 1;
    const f = await factory({ triage: () => (timeouts-- > 0 ? { status: "timed_out" } : undefined) as Outcome, config: { max_restart: 1 } });
    const it0 = await f.submit();
    await f.step();
    expect(await f.item(it0)).toMatchObject({ blocked_on: "human", blocked_reason: "max_restart", restart_count: 1 });
    f.source.queue.push({ kind: "retry_requested", source: it0.source, comment_id: "900", requester: alice });
    await f.controller.tickIntake();
    const queued = (await f.runs(it0)).at(-1)!;
    expect(queued).toMatchObject({ status: "queued", not_before: null });
    expect(await f.item(it0)).toMatchObject({ blocked_on: "none", restart_count: 2 });
    await f.step();
    expect((await f.item(it0)).stage).toBe("REVIEW");
  });

  it("on an item waiting out a backoff (no failed run blocking it) is refused with the existing reason", async () => {
    const f = await factory({ triage: failed });
    const it0 = await f.submit();
    await f.step();
    f.source.queue.push({ kind: "retry_requested", source: it0.source, comment_id: "901", requester: alice });
    await f.controller.tickIntake();
    expect(f.source.comments.at(-1)!.body).toContain("there is no failed run to retry");
  });
});

