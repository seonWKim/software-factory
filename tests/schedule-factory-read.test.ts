// The status read of a schedule agent run (design 08-schedules-actions): schedule.factory_read answers only
// overview.brief, items.list, items.merged and schedules.today, through the read port compose binds to the API
// registry's callCapability. A fake runner stands in for AgentRunner: no test here calls a model.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { buildRegistry, callCapability, declare } from "../src/api/registry.js";
import { array, object, string } from "../src/api/schema.js";
import { agentAction } from "../src/controller/units/schedule/plugins/agent/agent-action.js";
import { feedbackActionWith } from "../src/controller/units/schedule/plugins/feedback/feedback-action.js";
import { scheduledAction } from "../src/core/controller-deps.js";
import { type AddScheduleInput, addSchedule } from "../src/core/schedule.js";
import {
  FACTORY_READS, FACTORY_READ_TOOL, type GrantBrokerDeps, ScheduleGrantBroker, feedbackGrantHandOut, scheduleGrantTools, withSchedulePassports,
} from "../src/core/schedule-grants.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { RoutedScheduleAction } from "../src/impl/schedule-action/routed-action.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { AgentRunResult, AgentRunSpec, AgentRunner } from "../src/shared/agent-runner.js";
import type { ScheduleActionSpec } from "../src/shared/stores/schedule.js";
import type { ToolBroker } from "../src/shared/tool-broker.js";
import type { UserId } from "../src/shared/types.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { GRANT_TOOLS, READ_TOOLS } from "../src/worker/index.js";
import { statusRead } from "../src/impl/schedule-action/routed-action.js";
import type { Loaded } from "../src/load-config.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore, w1 } from "./helpers/store.js";
import { LEASE, enqueue, make } from "./ui-api-fixtures.js";
import { FakeRunner, FakeSandbox } from "./helpers/fakes/runner.js";

const ME = "local:owner" as UserId;
const PROJECT = "local:here:repo";
const SLOT = "2026-11-23T00:00:00.000Z";
const LEAK = "sk-leaked-value-123";
const scanner = new PatternEgressScanner(async () => [LEAK]);
const runCtx = { run_id: "schedule_sch_a_x" as never, work_item_id: "schedule:sch_a" as never, lease_token: 0 };

/** Grant deps whose read port records each call and answers `answer`. */
function deps(answer: (id: string, input: Record<string, unknown>) => { status: number; value: unknown } = (id) => ({ status: 200, value: { from: id } })) {
  const reads: { id: string; input: Record<string, unknown> }[] = [], ran: string[] = [], made: string[] = [];
  const d: GrantBrokerDeps = {
    exists: () => true, mkdir: async (p) => void made.push(p), exec: async (file) => (ran.push(file), ""), tools: GRANT_TOOLS,
    read: async (id, input) => (reads.push({ id, input }), answer(id, input)),
  };
  return { d, reads, ran, made };
}

const noInner: ToolBroker = { listTools: () => [], allTools: () => [], call: async (_c, name) => ({ ok: false, error_code: "unknown", message: name }) };

/** A store with one daily schedule doing `action`, the scheduler pass bound to the routed action over a runner that exposes broker tools (or not). */
async function setup(action: ScheduleActionSpec, answer: (spec: AgentRunSpec) => Partial<AgentRunResult>, exposes = true) {
  const clock = new FakeClock("2026-11-22T12:00:00.000Z");
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  const input: AddScheduleInput = { id: "sch_a", title: "Weekly brief", cadence: { kind: "daily", spec: "09:00" }, zone: "Asia/Seoul", created_by: ME, action };
  expect(await addSchedule(store, input, clock.now())).toMatchObject({ ok: true });
  const fake = new FakeRunner({ triage: async (spec) => answer(spec) });
  const runner: AgentRunner = exposes ? { exposes_tools: true, run: (spec) => fake.run(spec) } : fake;
  const base = { tools: READ_TOOLS, repo: "/repo", base_ref: "main" };
  const loaded = { config: { repo: { path: "/repo", base_branch: "main" }, deny_paths: [], run_timeout_ms: 60_000 } };
  const ctx = {
    loaded, repo: { owner: "o", name: "r" }, extraScanValues: [], store, runner, sandbox: new FakeSandbox(), tools: READ_TOOLS,
    scanner, project: PROJECT, routes: { agent: agentAction, feedback: feedbackActionWith(feedbackGrantHandOut(base, deps().d)) },
  };
  const pass = scheduledAction(store, new RoutedScheduleAction(ctx as never), silent, PROJECT);
  return { store, specs: fake.specs, fire: () => pass.fireDue(new Date(SLOT)) };
}

describe("a scheduled agent run's tools", () => {
  it("are Read, Glob, Grep and one status read tool, schedule.factory_read, named in its system prompt", async () => {
    const { store, specs, fire } = await setup({ kind: "agent", settings: { prompt: "Write one page on the past week" } }, () => ({ output: "ok" }));
    await fire();
    const spec = specs[0]!;
    expect(spec.tools.map((t) => t.name)).toEqual(["Read", "Glob", "Grep"]);
    expect(spec.tool_grants).toEqual([FACTORY_READ_TOOL]);
    for (const id of ["overview.brief", "items.list", "items.merged", "schedules.today"]) expect(spec.system_prompt).toContain(id);
    expect(spec.system_prompt).toContain(FACTORY_READ_TOOL);
    await store.close();
  });

  it("a feedback run gets the status read too, before its own grants", async () => {
    const grants = [{ kind: "browser", url: "http://localhost:5173/" }];
    const { store, specs, fire } = await setup({ kind: "feedback", settings: { prompt: "Try the page", grants } }, () => ({ output: { findings: [] } }));
    await fire();
    expect(specs[0]!.tool_grants[0]).toBe(FACTORY_READ_TOOL);
    expect(specs[0]!.tool_grants).toContain("schedule.browse");
    await store.close();
  });

  it("on a runner that cannot expose broker tools, the run goes without the status read", async () => {
    const { store, specs, fire } = await setup({ kind: "agent", settings: { prompt: "Look" } }, () => ({ output: "ok" }), false);
    await fire();
    expect(specs[0]!.tool_grants).toEqual([]);
    expect(specs[0]!.system_prompt).not.toContain(FACTORY_READ_TOOL);
    await store.close();
  });

  it("adds no other tool, shell, writable path or env", async () => {
    const { store, specs, fire } = await setup({ kind: "agent", settings: { prompt: "Look" } }, () => ({ output: "ok" }));
    await fire();
    const spec = specs[0]!;
    expect(spec.tools.every((t) => t.capability === "read")).toBe(true);
    expect(spec.writable_paths).toEqual([]);
    expect(spec.readable_paths).toBeUndefined();
    expect(spec.env_allowlist).toEqual({});
    await store.close();
  });

  it("keeps the answer's outgoing scan on the run row", async () => {
    const { store, fire } = await setup({ kind: "agent", settings: { prompt: "Look" } }, () => ({ output: { brief: `token ${LEAK}` } }));
    await fire();
    const [run] = await store.listScheduleRuns("sch_a");
    expect(run!.output).toContain("withheld");
    expect(run!.output).not.toContain(LEAK);
    await store.close();
  });
});

describe("schedule.factory_read", () => {
  it("answers each of the four status reads with the capability's own answer", async () => {
    const { d, reads } = deps();
    const broker = new ScheduleGrantBroker("sch_a", [], d);
    expect(broker.allTools().map((t) => t.name)).toContain(FACTORY_READ_TOOL);
    for (const id of ["overview.brief", "items.list", "items.merged", "schedules.today"]) {
      expect(FACTORY_READS).toContain(id);
      expect(await broker.call(runCtx, FACTORY_READ_TOOL, { id, input: { hours: 24 } })).toEqual({ ok: true, content: JSON.stringify({ from: id }) });
    }
    expect(reads.map((r) => r.id)).toEqual(["overview.brief", "items.list", "items.merged", "schedules.today"]);
    expect(reads[0]!.input).toEqual({ hours: 24 });
  });

  it("through the registry, answers items.merged as callCapability does", async () => {
    const clock = new FakeClock("2026-12-12T12:00:00.000Z");
    const merged = [{ work_item_id: "wi_a", title: "Done thing", merge_sha: "bbb", merged_at: "2026-12-12T11:00:00.000Z" }];
    const sd = { clock, scanner, store: { listMergeEvaluations: async () => merged } } as unknown as ServerDeps;
    const read: GrantBrokerDeps["read"] = (id, input) => callCapability(REGISTRY, sd, id, input, new Withholder(scanner));
    const r = await new ScheduleGrantBroker("sch_a", [], { ...deps().d, read }).call(runCtx, FACTORY_READ_TOOL, { id: "items.merged", input: { hours: 2 } });
    expect(r).toEqual({ ok: true, content: JSON.stringify((await read("items.merged", { hours: 2 })).value) });
    expect(JSON.stringify(r)).toContain("Done thing");
  });

  it("each answer leaves through the Withholder: a secret in a capability's answer never reaches the run", async () => {
    const leaky = declare({
      id: "items.list", area: "items", description: "Leaks.", permission: "read", method: "GET", path: "/api/v1/items",
      input: object({}), output: object({ items: array(object({ id: string(), title: string() })) }), run: () => ({ items: [{ id: "wi_1", title: `token ${LEAK}` }] }),
    });
    const sd = { clock: new FakeClock(), scanner } as unknown as ServerDeps;
    const read: GrantBrokerDeps["read"] = (id, input) => callCapability(buildRegistry([leaky]), sd, id, input, new Withholder(scanner));
    const r = await new ScheduleGrantBroker("sch_a", [], { ...deps().d, read }).call(runCtx, FACTORY_READ_TOOL, { id: "items.list" });
    expect(JSON.stringify(r)).not.toContain(LEAK);
  });

  it("refuses any other capability and calls none", async () => {
    const { d, reads } = deps();
    const broker = scheduleGrantTools(noInner, async () => [], d);
    for (const id of ["tasks.create", "settings.write", "contexts.list", "projects.read-file", "logs.tail", "", 7]) {
      expect(await broker.call(runCtx, FACTORY_READ_TOOL, { id })).toMatchObject({ ok: false, error_code: "refused" });
    }
    expect(await broker.call(runCtx, FACTORY_READ_TOOL, {})).toMatchObject({ ok: false, error_code: "refused" });
    expect(reads).toEqual([]);
  });

  it("serves only a schedule run: any other run's call is not granted and reads nothing", async () => {
    const { d, reads } = deps();
    const broker = scheduleGrantTools(noInner, async () => [], d);
    expect(broker.allTools().map((t) => t.name)).toContain(FACTORY_READ_TOOL);
    expect(broker.listTools([FACTORY_READ_TOOL]).map((t) => t.name)).toEqual([FACTORY_READ_TOOL]);
    expect(await broker.call({ ...runCtx, work_item_id: "wi_1" as never }, FACTORY_READ_TOOL, { id: "items.list" })).toMatchObject({ ok: false, error_code: "not_granted" });
    expect(reads).toEqual([]);
  });

  it("grants no write, shell, secret or context folder", async () => {
    const { d, ran, made } = deps();
    const broker = new ScheduleGrantBroker("sch_a", [], d);
    const descriptor = broker.allTools().find((t) => t.name === FACTORY_READ_TOOL)!;
    expect(descriptor.read_only).toBe(true);
    expect((descriptor.input_schema as { properties: { id: { enum: string[] } } }).properties.id.enum).toEqual([...FACTORY_READS]);
    for (const id of FACTORY_READS) await broker.call(runCtx, FACTORY_READ_TOOL, { id });
    expect(ran).toEqual([]);
    expect(made).toEqual([]);
    const run = await broker.handOut({ tools: READ_TOOLS, repo: "/repo", base_ref: "main" });
    expect(run).toEqual({ tools: [...READ_TOOLS], repo: "/repo", base_ref: "main", writable_paths: [], tool_grants: [] });
    expect(FACTORY_READS.some((id) => /^(contexts|secrets|settings\.write|tasks\.create|projects)\b/.test(id))).toBe(false);
  });

  it("holds a run passport over the status read, and keeps the runner's broker-tool flag", async () => {
    const begun: { grants: readonly string[] }[] = [];
    const runner = withSchedulePassports({ exposes_tools: true, run: async () => ({}) as never }, { begin: async (r) => void begun.push(r), end: () => {} }, PROJECT);
    expect(runner.exposes_tools).toBe(true);
    await runner.run({ run_id: "schedule_sch_a_x", work_item_id: "schedule:sch_a", lease_token: 0, tool_grants: [FACTORY_READ_TOOL] } as never);
    expect(begun.map((b) => b.grants)).toEqual([[FACTORY_READ_TOOL]]);
  });
});

describe("schedule.factory_read over compose's read port", () => {
  it("gives items.list and overview.brief the dashboard's deps: a running run whose heartbeat went stale is stuck", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-12T12:00:00.000Z"));
    const item = await make(store, 1, "Stale run");
    await claimRequested(store, clock, await enqueue(store, item, "implement", "stale:i", { stage: "RUNNING" }), w1);
    clock.advance(LEASE + 1);
    const loaded = { file: {}, config: { lease_ms: LEASE, repo: { owner: "o", name: "r" }, settings: { defaults: {}, projects: {} } } } as unknown as Loaded;
    const broker = new ScheduleGrantBroker("sch_a", [], { ...deps().d, read: statusRead(loaded, { store, clock, scanner }) });
    const list = await broker.call(runCtx, FACTORY_READ_TOOL, { id: "items.list" });
    expect(list).toMatchObject({ ok: true });
    const rows = (JSON.parse((list as { content: string }).content) as { items: { id: string; item_phase: string }[] }).items;
    expect(rows.find((r) => r.id === item.id)?.item_phase).toBe("stuck");
    const brief = await broker.call(runCtx, FACTORY_READ_TOOL, { id: "overview.brief" });
    expect(brief.ok).toBe(true);
    expect((brief as { content: string }).content).toContain("Stale run");
    await store.close();
  });
});
