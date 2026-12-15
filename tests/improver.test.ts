import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import {
  SYSTEM_ITEM, dailyImproveKey, enqueueImprove, groupFailures, issueMarker, markerKey, runImprove, systemSource, utcDay,
} from "../src/core/improver.js";
import { ASK_PROPOSAL, type AskRow, OWNER_ASK, type ProposalRow } from "../src/core/owner-asks.js";
import { Worker } from "../src/worker/index.js";
import type { Run, RunId, Timestamp, WorkItemId, WorkerId } from "../src/shared/types.js";
import type { AgentRunner } from "../src/shared/agent-runner.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { claimNext } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";
import { FakeAuth, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { PROJECT, cleanScanner, config, prompts, silent } from "./helpers/fakes/config.js";

const DAY = 86_400_000;

/** A failed run as the store returns it, for the pure grouping. */
function failed(id: string, item: string, code: string, detail: string, finished_at: string): Run {
  return {
    id: id as RunId, work_item_id: item as WorkItemId, kind: "implement", status: "failed", finished_at: finished_at as Timestamp,
    outcome: { status: "failed", error_code: code, detail, infra: false },
  } as Run;
}

/** Four failed runs: three share a code and a detail that differs only in numbers and a sha, one is different. */
const FIXTURE: readonly Run[] = [
  failed("run_a", "wi_1", "checks_failed", "npm test exited 1: 3 failing tests in tests/x.test.ts:12 at abc1234", "2026-01-01T01:00:00.000Z"),
  failed("run_b", "wi_2", "checks_failed", "npm test exited 2: 15 failing tests in tests/x.test.ts:40 at 9f8e7d6c5b", "2026-01-01T02:00:00.000Z"),
  failed("run_c", "wi_1", "checks_failed", "npm  test exited 1:  7 failing tests in tests/x.test.ts:3 at deadbeef1", "2026-01-01T03:00:00.000Z"),
  failed("run_d", "wi_3", "diff_too_large", "1200 lines over max_diff_lines", "2026-01-01T04:00:00.000Z"),
];

describe("improve: grouping", () => {
  it("one group of the three runs that share a code and normalized detail, one one-run pattern", () => {
    const { groups, patterns } = groupFailures(FIXTURE);
    expect(groups).toEqual([
      {
        error_code: "checks_failed",
        detail: "npm test exited #: # failing tests in tests/x.test.ts:# at <id>",
        run_ids: ["run_a", "run_b", "run_c"],
        work_item_ids: ["wi_1", "wi_2"],
      },
    ]);
    expect(patterns).toEqual([{ error_code: "diff_too_large", detail: "# lines over max_diff_lines", run_ids: ["run_d"], work_item_ids: ["wi_3"] }]);
  });

  it("is deterministic: the same runs in any order give an identical report", () => {
    const expected = JSON.stringify(groupFailures(FIXTURE));
    expect(JSON.stringify(groupFailures([...FIXTURE].reverse()))).toBe(expected);
    expect(JSON.stringify(groupFailures([FIXTURE[2]!, FIXTURE[0]!, FIXTURE[3]!, FIXTURE[1]!]))).toBe(expected);
  });
});

/** A controller with no source: the daily improve step needs only the store. */
function controller(store: FactoryStore, clock: FakeClock): ControllerRole {
  return new ControllerRole({ store, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner });
}

async function improveRuns(store: FactoryStore): Promise<Run[]> {
  const item = await store.getWorkItemBySource("local", systemSource(PROJECT.key).id);
  return item ? (await store.listRuns(item.id)).filter((r) => r.kind === "improve") : [];
}

describe("improve: scheduling", () => {
  it("the daily tick queues one improve run for the current UTC day; another tick that day, on any replica, queues none", async () => {
    const clock = new FakeClock("2026-03-04T08:30:00.000Z");
    const { store } = await newStore(clock);
    const c = controller(store, clock);
    await c.tickImprove();
    await c.tickImprove();
    clock.advance(10 * 60 * 60_000); // still 2026-03-04 (18:30 UTC)
    await controller(store, clock).tickImprove();
    const runs = await improveRuns(store);
    expect(runs.map((r) => r.idempotency_key)).toEqual([dailyImproveKey(PROJECT.key, "2026-03-04")]);
    // The day before, in full.
    expect(runs[0]!.input?.improve).toEqual({ window_start: "2026-03-03T00:00:00.000Z", window_end: "2026-03-04T00:00:00.000Z" });
    // The system work item: held for good, never triaged.
    const item = (await store.getWorkItem(runs[0]!.work_item_id))!;
    expect(item).toMatchObject({ stage: "NEW", blocked_on: "upstream", blocked_reason: SYSTEM_ITEM, project: PROJECT.key });

    clock.advance(DAY);
    await c.tickImprove();
    expect((await improveRuns(store)).map((r) => r.idempotency_key)).toContain(dailyImproveKey(PROJECT.key, "2026-03-05"));
  });

  it("factory improve queues exactly one run with a key of its own, so the day's slot still gets its run", async () => {
    const clock = new FakeClock("2026-03-04T08:30:00.000Z");
    const { store } = await newStore(clock);
    const manual = await enqueueImprove({ store, clock }, PROJECT.key, "manual");
    expect(manual.created).toBe(true);
    expect(manual.run.idempotency_key).not.toBe(dailyImproveKey(PROJECT.key, utcDay(clock.now())));
    expect((await improveRuns(store)).map((r) => r.id)).toEqual([manual.run.id]);
    await controller(store, clock).tickImprove();
    const keys = (await improveRuns(store)).map((r) => r.idempotency_key);
    expect(keys).toContain(manual.run.idempotency_key);
    expect(keys).toContain(dailyImproveKey(PROJECT.key, "2026-03-04"));
    // One system work item for both.
    expect(new Set((await improveRuns(store)).map((r) => r.work_item_id)).size).toBe(1);
  });
});

/** A runner and an LLM that fail the test if anything calls them: a worker with no LLM provider asks no model. */
const noRunner: AgentRunner = {
  run: () => {
    throw new Error("the improve run called the agent runner");
  },
} as unknown as AgentRunner;
const noLlm: LLMProvider = {
  complete: () => {
    throw new Error("the improve run called the model");
  },
} as unknown as LLMProvider;

class NoSandbox extends FakeSandbox {
  override create(): never {
    throw new Error("the improve run made a sandbox");
  }
}

/** Fails a triage run of a new item `n` with `code` and `detail`, at the clock's time. */
async function failRun(store: FactoryStore, clock: FakeClock, n: number, code: string, detail: string): Promise<RunId> {
  await store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } });
  const run = (await claimNext(store, clock, "seed", ["triage"]))!;
  await store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: code, detail, infra: false });
  return run.id;
}

describe("improve: the run", () => {
  it("a worker with no LLM provider claims it like any run and stores one report of the window; no model is called, nothing is filed", async () => {
    const clock = new FakeClock("2026-03-03T06:00:00.000Z");
    const { store } = await newStore(clock);
    // Before the window: not counted.
    await failRun(store, clock, 1, "checks_failed", "npm test exited 1: 2 failing tests");
    clock.set("2026-03-04T01:00:00.000Z");
    const in1 = await failRun(store, clock, 2, "checks_failed", "npm test exited 1: 3 failing tests");
    clock.advance(60_000);
    const in2 = await failRun(store, clock, 3, "checks_failed", "npm test exited 1: 9 failing tests");
    clock.advance(60_000);
    const in3 = await failRun(store, clock, 4, "agent_timed_out", "no answer in 1800000 ms");
    clock.set("2026-03-05T00:00:01.000Z");
    // After the window (the improve day itself): not counted either.
    await failRun(store, clock, 5,"checks_failed", "npm test exited 1: 4 failing tests");

    const c = new ControllerRole({ store, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner, llm: noLlm });
    await c.tickImprove();
    const worker = new Worker({
      id: "w1" as WorkerId, store, sandbox: new NoSandbox(), runner: noRunner, broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config, prompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
    });
    expect(await requestThenTick(store, clock, () => worker.tick())).toBe(true);

    const [run] = await improveRuns(store);
    expect(run).toMatchObject({ status: "succeeded", attempt: 1 });
    const report = (await store.getImproveReport(run!.id))!;
    expect(report).toMatchObject({
      run_id: run!.id,
      project: PROJECT.key,
      window_start: "2026-03-04T00:00:00.000Z",
      window_end: "2026-03-05T00:00:00.000Z",
    });
    expect(report.groups.map((g) => [g.error_code, g.run_ids])).toEqual([["checks_failed", [in1, in2]]]);
    expect(report.groups[0]!.work_item_ids).toHaveLength(2);
    expect(report.patterns.map((g) => [g.error_code, g.run_ids])).toEqual([["agent_timed_out", [in3]]]);
    expect(run!.outcome).toMatchObject({ status: "succeeded", data: { report_id: report.id, groups: 1, patterns: 1, tokens: 0 } });
    expect((await store.listTables()).find((t) => t.name === "controller_filed_patterns")!.rows).toBe(0);

    // The controller acknowledges it and leaves the system item as it was.
    const before = (await store.getWorkItem(run!.work_item_id))!;
    await c.tickRuns();
    expect((await store.getRun(run!.id))!.acknowledged_at).not.toBeNull();
    expect(await store.getWorkItem(run!.work_item_id)).toMatchObject({ stage: before.stage, blocked_reason: SYSTEM_ITEM });
  });
});

describe("improve: the owner's asks (design 07-improve-report)", () => {
  /** An item of `project` that asks the owner for `reason` now, answered `answer` an hour later (null: not answered). */
  async function ask(store: FactoryStore, clock: FakeClock, n: number, reason: string, answer: string | null, project = PROJECT.key) {
    const { item } = await store.createWorkItem({ ...issue(n), project }, system);
    const asked = await store.transition({
      id: item.id, expected_version: item.version, actor: system, reason, patch: { blocked_on: "human", blocked_reason: `${reason}:x` }, detail: { ask_reason: reason, ask_tier: 1 },
    });
    if (!asked.ok) throw new Error(asked.reason);
    if (answer === null) return;
    clock.advance(3_600_000);
    const r = await store.transition({ id: item.id, expected_version: asked.item.version, actor: system, reason: answer, patch: { blocked_on: "none", blocked_reason: null } });
    if (!r.ok) throw new Error(r.reason);
  }

  it("lists the window's top ask reasons with their counts, and proposes a reason approved unchanged 10 times in a row as text only", async () => {
    const clock = new FakeClock("2026-03-01T00:00:00.000Z");
    const { store } = await newStore(clock);
    let n = 0;
    // Before the window: nine approvals unchanged, which only the proposal reads.
    for (let i = 0; i < 9; i++) await ask(store, clock, ++n, "spec_pending", "spec_approved");
    clock.set("2026-03-04T01:00:00.000Z");
    await ask(store, clock, ++n, "spec_pending", "spec_approved"); // the tenth in a row
    await ask(store, clock, ++n, "run_failed", null);
    await ask(store, clock, ++n, "run_failed", "retry_requested");
    await ask(store, clock, ++n, "max_loops", "spec_rejected", "github:github.com:R_other"); // another project
    clock.set("2026-03-05T06:00:00.000Z");
    const { run } = await enqueueImprove({ store, clock }, PROJECT.key, "daily");

    const report = await runImprove({ store, storage: new MemoryStorage(), scanner: cleanScanner }, run!, { project: PROJECT.key });
    const asks = report.patterns.filter((p) => p.error_code === OWNER_ASK) as AskRow[];
    expect(asks.map((r) => [r.detail, r.asks, r.answered, r.approved_unchanged])).toEqual([["run_failed", 2, 1, 0], ["spec_pending", 1, 1, 1]]);
    const proposals = report.patterns.filter((p) => p.error_code === ASK_PROPOSAL) as ProposalRow[];
    expect(proposals.map((r) => [r.detail, r.run_length])).toEqual([["spec_pending", 10]]);
    expect(proposals[0]!.text).toContain("`/standing`");
    expect(report.patterns.map((p) => p.error_code)).toEqual([OWNER_ASK, OWNER_ASK, ASK_PROPOSAL]);
    // Text only: no standing rule is written.
    expect(await store.listStandingRules()).toEqual([]);
  });
});

describe("improve: the filed marker", () => {
  it("markerKey reads the pattern key of the first improve marker in a body, null without one", () => {
    expect(markerKey(`Recurring failure\n\nthe runs\n\n${issueMarker("1afc75760aeaa7", "ir_abc")}`)).toBe("1afc75760aeaa7");
    expect(markerKey("<!-- factory:improve-comment:1afc:ir_abc -->")).toBeNull();
    expect(markerKey("no marker")).toBeNull();
  });
});
