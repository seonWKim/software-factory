import { describe, expect, it } from "vitest";
import { FILED_INTAKE_MS } from "../src/core/alarms.js";
import { OUTCOME_WAIT_MS, enqueueImprove, manualWindow, patternKey, settleOutcomes } from "../src/core/improver.js";
import { type ControllerDeps } from "../src/core/controller-deps.js";
import { RECURRING_FAILURE, type CloseReason, type RunOutcome, type WipRef, type WorkItemId } from "../src/shared/types.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import outcomeMigration from "../src/controller/migrations/20261111T1500-controller-filed-pattern-outcome.migration.js";
import { tableColumns, type MigrationDb } from "../src/state/index.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, silent } from "./helpers/fakes/config.js";
import { claimNext, claimRequested } from "./helpers/bus-claim.js";
import { PROJECT_KEY, issue, newStore, system } from "./helpers/store.js";

// Issue #511: a failed run of a filed pattern holds its item for a person at once (design 05-alarms), and a filed
// pattern's outcome says whether its fix held seven days after it closed (design 07-self-improvement).

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const BOOM = { error_code: "checks_failed", detail: "npm test exited #: boom" };
const KEY = patternKey(BOOM);
const boom = (detail = "npm test exited 1: boom"): RunOutcome => ({ status: "failed", error_code: "checks_failed", detail, infra: false });

let next = 1;
/** Finishes one implement run on a new item with `outcome`, a minute after the last. */
async function finish(store: FactoryStore, clock: FakeClock, outcome: RunOutcome = boom()) {
  clock.advance(MIN);
  const n = next++;
  const { item } = await store.createWorkItem(issue(n), system);
  const { run: queued } = await store.enqueueRun({ work_item_id: item.id, kind: "implement", idempotency_key: `k${n}` });
  const run = (await claimRequested(store, clock, queued, "w"))!;
  await store.completeRun(run.id, run.lease!.token, outcome);
  return run;
}

/** BOOM's pattern filed as item `n` (design §7), not in the store yet: filed, nobody started it. */
async function file(store: FactoryStore, n = 100) {
  const { run } = await enqueueImprove({ store, clock: new FakeClock() }, PROJECT_KEY, "manual");
  const { report } = await store.recordImproveReport({ run_id: run.id, project: PROJECT_KEY, ...manualWindow(new Date()), groups: [], patterns: [] });
  const row = (await store.takeFiledPattern({ project: PROJECT_KEY, pattern_key: KEY, ...BOOM, report_id: report.id })).row;
  await store.setFiledPatternRef(row.id, row.report_id, issueRef(n));
  return row;
}

/** The filed item `n` taken into the store and closed with `reason`. */
async function closeFix(store: FactoryStore, reason: CloseReason, n = 100) {
  const { item } = await store.createWorkItem({ ...issue(n), source: issueRef(n) }, system);
  await store.transition({
    id: item.id, expected_version: item.version, actor: system, reason: "closed",
    patch: { stage: "CLOSED", close_reason: reason, ...(reason === "completed" ? { merge_sha: "abc1234" } : {}) },
  });
  return item;
}

function controller(store: FactoryStore, clock: FakeClock, over: Partial<ControllerDeps> = {}): ControllerRole {
  return new ControllerRole({ store, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner, source: new FakeSource(), ...over });
}

const holds = async (store: FactoryStore, id: WorkItemId) => (await store.listStateChanges(id)).filter((c) => c.reason === RECURRING_FAILURE);

describe("filed pattern: hold at the first matching run", () => {
  it("a failed run of an open filed pattern holds its item for a person, the pattern key in the state change", async () => {
    const { store, clock } = await newStore();
    await file(store);
    const r = await finish(store, clock);
    await controller(store, clock).tickAlarms();
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "human", blocked_reason: RECURRING_FAILURE });
    expect(await holds(store, r.work_item_id)).toEqual([expect.objectContaining({ detail: { pattern_key: KEY, ask_reason: "recurring_failure", ask_tier: null } })]);
  });

  it("a second hold step on the same runs changes nothing and writes no second state change", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    await file(store);
    const r = await finish(store, clock);
    await c.tickAlarms();
    const held = await store.getWorkItem(r.work_item_id);
    await c.tickAlarms();
    expect(await store.getWorkItem(r.work_item_id)).toEqual(held);
    expect(await holds(store, r.work_item_id)).toHaveLength(1);
  });

  it("a hold a person cleared is not put back by the same run", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    await file(store);
    const r = await finish(store, clock);
    await c.tickAlarms();
    const held = (await store.getWorkItem(r.work_item_id))!;
    clock.advance(MIN);
    await store.transition({ id: held.id, expected_version: held.version, actor: system, reason: "cleared", patch: { blocked_on: "none", blocked_reason: null } });
    await c.tickAlarms();
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "none" });
    expect(await holds(store, r.work_item_id)).toHaveLength(1);
  });

  it("the re-raise alert and the hold's state change name the same pattern key", async () => {
    const { store, clock } = await newStore();
    await file(store);
    const runs = [await finish(store, clock), await finish(store, clock), await finish(store, clock)];
    await controller(store, clock).tickAlarms();
    const reraise = (await store.listAlerts({ limit: 10 })).find((a) => a.pattern_key.startsWith("recurring:"));
    for (const r of runs) {
      const [hold] = await holds(store, r.work_item_id);
      expect(reraise?.pattern_key).toBe(`recurring:${hold!.detail!.pattern_key}`);
    }
  });

  it("holds nothing for a closed filed item, a run before the filing, or another pattern", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    const before = await finish(store, clock);
    clock.advance(MIN);
    await file(store);
    const other = await finish(store, clock, boom("something else"));
    await c.tickAlarms();
    for (const r of [before, other]) expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "none" });

    await closeFix(store, "failed");
    const after = await finish(store, clock);
    await c.tickAlarms();
    expect(await store.getWorkItem(after.work_item_id)).toMatchObject({ blocked_on: "none" });
  });
});

describe("filed pattern: a filed item that is no longer open, and /retry", () => {
  /** A person's `/retry` on the item `id`, on its own issue. */
  const retry = async (store: FactoryStore, c: ControllerRole, id: WorkItemId) =>
    c.handleEvent({ kind: "retry_requested", source: (await store.getWorkItem(id))!.source, comment_id: `retry-${id}`, requester: alice });

  it("a filed item never taken into the store holds nothing once FILED_INTAKE_MS passed since filing (closed or unlabelled before intake)", async () => {
    const { store, clock } = await newStore();
    await file(store);
    clock.advance(FILED_INTAKE_MS);
    const r = await finish(store, clock);
    await controller(store, clock).tickAlarms();
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "none", blocked_reason: null });
    expect(await holds(store, r.work_item_id)).toEqual([]);
  });

  it("/retry lifts a recurring_failure hold: its queued run is claimed, and neither the hold step nor the re-raise puts the hold back for the same run", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    await file(store);
    const r = await finish(store, clock);
    // A triage run, so `finish` (which claims implement runs) leaves it queued.
    await store.enqueueRun({ work_item_id: r.work_item_id, kind: "triage", idempotency_key: `${r.id}:retry` });
    await c.tickAlarms();
    // The hold is the run scheduler's: its plan requests none of the held item's runs.
    const planned = async () => (await store.planRunRequests({ workers: 4 })).request.map((q) => q.run.work_item_id);
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "human", blocked_reason: RECURRING_FAILURE });
    expect(await planned()).not.toContain(r.work_item_id);

    clock.advance(MIN);
    await retry(store, c, r.work_item_id);
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "none", blocked_reason: null });
    expect((await store.listStateChanges(r.work_item_id)).at(-1)).toMatchObject({ reason: "retry_requested", actor: { kind: "user" } });

    // Two more failures on other items: the pattern re-raises within the hour and holds those, not this one again.
    // With tokens, so the zero-token alarm pauses no claim.
    const used = { ...boom(), usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null, model: null } };
    const more = [await finish(store, clock, used), await finish(store, clock, used)];
    await c.tickAlarms();
    expect((await store.listAlerts({ limit: 10 })).some((a) => a.pattern_key === `recurring:${KEY}`)).toBe(true);
    for (const m of more) expect(await store.getWorkItem(m.work_item_id)).toMatchObject({ blocked_reason: RECURRING_FAILURE });
    expect(await store.getWorkItem(r.work_item_id)).toMatchObject({ blocked_on: "none" });
    expect(await holds(store, r.work_item_id)).toHaveLength(1);
    expect(await planned()).toContain(r.work_item_id);
    expect((await claimNext(store, clock, "w2", ["triage"]))?.work_item_id).toBe(r.work_item_id);
  });
  it("/retry +paths on a recurring_failure hold widens the allowed paths and queues a fresh implement run from the kept wip branch; the held retry is cancelled and not retried", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    await file(store);
    clock.advance(MIN);
    const { item } = await store.createWorkItem(issue(next++), system);
    const running = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "approved", patch: { stage: "RUNNING", allowed_paths: ["src/x.ts"] } });
    if (!running.ok) throw new Error("transition failed");
    const { run: first } = await store.enqueueRun({ work_item_id: item.id, kind: "implement", idempotency_key: `${item.id}:implement:0` });
    const run = (await claimRequested(store, clock, first, "w"))!;
    const wip: WipRef = { branch: `factory/wip/${item.id}/${run.id}`, head: "abc1234", commits: 2, summary: "", next_steps: "", conflicts: [] };
    await store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "checks_failed", detail: "npm test exited 1: boom", infra: false, wip });
    // The controller acked the failure with its retry queued (behind a backoff), then the alarm step held the item.
    const held = (await store.getWorkItem(item.id))!;
    await store.transition({ id: item.id, expected_version: held.version, actor: system, reason: "run_retry_scheduled", patch: {}, ack_run: run.id, enqueue: { kind: "implement", idempotency_key: `${run.idempotency_key}:retry`, input: { wip } } });
    await c.tickAlarms();
    expect(await store.getWorkItem(item.id)).toMatchObject({ blocked_on: "human", blocked_reason: RECURRING_FAILURE });

    clock.advance(MIN);
    await c.handleEvent({ kind: "retry_requested", source: item.source, comment_id: `retry-${item.id}`, requester: alice, note: "+paths a/b.ts" });
    const after = (await store.getWorkItem(item.id))!;
    expect(after).toMatchObject({ blocked_on: "none", blocked_reason: null });
    expect(after.allowed_paths).toContain("a/b.ts");
    const queued = (await store.listRuns(item.id)).filter((r) => r.status === "queued");
    expect(queued).toEqual([expect.objectContaining({ kind: "implement", input: { wip } })]);
    expect(queued[0]!.idempotency_key).not.toBe(`${run.idempotency_key}:retry`);

    // The cancelled retry is acknowledged as ignored: no second run is queued for it.
    await c.tickRuns();
    expect((await store.listRuns(item.id)).filter((r) => r.status === "queued").map((r) => r.id)).toEqual([queued[0]!.id]);
  });
});

describe("filed pattern: outcome seven days after its fix closed", () => {
  const outcome = async (store: FactoryStore) => (await store.getFiledPattern(PROJECT_KEY, KEY))!;

  it("no matching failed run in the seven days after a completed close: holds", async () => {
    const { store, clock } = await newStore();
    const c = controller(store, clock);
    await file(store);
    await closeFix(store, "completed");
    await finish(store, clock, boom("something else"));
    clock.advance(OUTCOME_WAIT_MS);
    await c.tickImprove();
    expect(await outcome(store)).toMatchObject({ outcome: "holds", outcome_at: clock.now().toISOString() });
  });

  it("a matching failed run in the seven days after a completed close: regressed", async () => {
    const { store, clock } = await newStore();
    await file(store);
    await closeFix(store, "completed");
    clock.advance(3 * DAY);
    await finish(store, clock);
    clock.advance(OUTCOME_WAIT_MS);
    await controller(store, clock).tickImprove();
    expect(await outcome(store)).toMatchObject({ outcome: "regressed" });
  });

  it("no outcome before seven days have passed since the close", async () => {
    const { store, clock } = await newStore();
    await file(store);
    await closeFix(store, "completed");
    clock.advance(OUTCOME_WAIT_MS - MIN);
    expect(await settleOutcomes({ store, clock }, PROJECT_KEY)).toEqual([]);
    expect(await outcome(store)).toMatchObject({ outcome: null, outcome_at: null });
  });

  it("is written once: a second step, or two at once, write nothing more", async () => {
    const { store, clock } = await newStore();
    const row = await file(store);
    await closeFix(store, "completed");
    clock.advance(OUTCOME_WAIT_MS);
    const [a, b] = await Promise.all([settleOutcomes({ store, clock }, PROJECT_KEY), settleOutcomes({ store, clock }, PROJECT_KEY)]);
    expect([...a, ...b].map((p) => p.pattern_key)).toEqual([KEY]);
    const first = await outcome(store);
    clock.advance(MIN);
    expect(await settleOutcomes({ store, clock }, PROJECT_KEY)).toEqual([]);
    expect(await store.setFiledPatternOutcome(row.id, "regressed", clock.now().toISOString() as never)).toBe(false);
    expect(await outcome(store)).toEqual(first);
  });

  it("an open item, or one closed as failed, rejected or duplicate, gets no outcome", async () => {
    for (const reason of [null, "failed", "rejected", "duplicate"] as const) {
      const { store, clock } = await newStore();
      await file(store);
      if (reason) await closeFix(store, reason);
      else await store.createWorkItem({ ...issue(100), source: issueRef(100) }, system);
      clock.advance(2 * OUTCOME_WAIT_MS);
      expect(await settleOutcomes({ store, clock }, PROJECT_KEY)).toEqual([]);
      expect(await outcome(store)).toMatchObject({ outcome: null });
    }
  });
});

describe("migration: filed pattern outcome", () => {
  it("adds nullable outcome and outcome_at, keeps existing rows unset, and a rerun changes nothing", async () => {
    const { store } = await newStore();
    const db: MigrationDb = { dialect: "sqlite", all: (s, p) => store.db.all(s, p), run: (s, p) => store.db.run(s, p) };
    const row = await file(store);
    for (const col of ["outcome", "outcome_at"]) await db.run(`ALTER TABLE controller_filed_patterns DROP COLUMN ${col}`);
    expect(outcomeMigration).toMatchObject({ change: "additive" });
    await outcomeMigration.up(db);
    await outcomeMigration.up(db);
    expect(await tableColumns(db, "controller_filed_patterns")).toEqual(expect.arrayContaining(["outcome", "outcome_at"]));
    expect(await store.getFiledPattern(PROJECT_KEY, KEY)).toMatchObject({ id: row.id, outcome: null, outcome_at: null });
  });
});
