// GET /api/v1/efficiency (design 06-efficiency) over a store fake that has only the read methods the route may use:
// the hourly, daily and weekly windows by merge time, the figures over the period asked for (7 days by default, a
// preset, a custom duration or from/to) against the period before it, the period's validation, the not-counted
// numbers, adopted and unfinished items left out, titles through the Withholder, and a 405 for a POST (read-only).

import { describe, expect, it } from "vitest";
import { noVerdicts } from "../src/core/merge-evaluation.js";
import { type MergeEvaluation, type MergeWindow } from "../src/shared/stores/merge-evaluation.js";
import type { Run, RunAttempt, RunId, RunOutcome, StateChange, StateChangeId, Tier, Timestamp, WorkItem, WorkItemId } from "../src/shared/types.js";
import type { FactoryStore, SettingChange, SettingOverride } from "../src/interfaces/factory-store.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import { type UiDeps, respond } from "../src/ui/server.js";

const NOW = "2026-11-20T12:30:00.000Z"; // a Friday; its ISO week starts 2026-11-16
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const SECRET = `ghp_${"Ab3".repeat(12)}`;
const iso = (ms: number) => new Date(ms).toISOString() as Timestamp;
const ago = (ms: number) => Date.parse(NOW) - ms;
const ok = (tokens: number, cost: number | null): RunOutcome => ({
  status: "succeeded", summary: "ok", data: { tokens, usage: { input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: cost, model: null } },
});

const evaluation = (id: WorkItemId, tier: Tier | null, merged: number, over: Partial<MergeEvaluation> = {}): MergeEvaluation => ({
  work_item_id: id, project: "p", merge_sha: `sha-${id}`, tier, merged_by: "system:merge", merged_at: iso(merged), token_cost: 0, title: null,
  reverted: 0, fixed_forward: 0, verdicts: noVerdicts(), explicit: noVerdicts(), critical: 0, audited: false, ...over,
});

/** A store fake: items, runs and merge evaluations in memory, with only the read methods efficiency uses. Writes throw. */
function fakeStore() {
  const items = new Map<WorkItemId, WorkItem>();
  const runs: Run[] = [];
  const merges: MergeEvaluation[] = [];
  const changes: StateChange[] = [];
  const attempts: RunAttempt[] = [];
  const settings: SettingChange[] = [];
  const overrides: SettingOverride[] = [];
  let n = 0;
  const reads = {
    async listMergeEvaluations(w: MergeWindow) {
      const since = w !== null && typeof w === "object" ? iso(Date.parse(NOW) - w.within_ms) : w;
      return merges.filter((m) => since === null || m.merged_at >= since);
    },
    async listRunsOfItems(ids: readonly WorkItemId[]) { return runs.filter((r) => ids.includes(r.work_item_id)); },
    async listStateChangesOfItems(ids: readonly WorkItemId[]) { return changes.filter((c) => ids.includes(c.work_item_id)); },
    async listRunAttempts(id: WorkItemId) { return attempts.filter((a) => runs.find((r) => r.id === a.run_id)?.work_item_id === id); },
    async listSettingChanges(limit: number) { return [...settings].reverse().slice(0, limit); },
    async listSettingOverrides() { return [...overrides]; },
    async listHostSleeps() { return []; },
    async listClaimDecisionsSince() { return []; },
    async listWorkItemsWhere(f: { stage?: string; updated_since?: Timestamp }) {
      return [...items.values()].filter((i) => (!f.stage || i.stage === f.stage) && (!f.updated_since || i.updated_at >= f.updated_since));
    },
  };
  const store = new Proxy(reads, {
    get: (t, k) => (k in t ? t[k as keyof typeof t] : () => { throw new Error(`write or unexpected read: ${String(k)}`); }),
  }) as unknown as FactoryStore;
  return {
    store,
    /** A finished item created `took` before its merge `mergedAgo` ago, with runs of [hours, tokens, cost] each. */
    finished(title: string, mergedAgo: number, took: number, runSpecs: [number, number | null, number | null][], over: Partial<WorkItem> = {}) {
      const id = `wi_${++n}` as WorkItemId;
      const merged = ago(mergedAgo);
      items.set(id, { id, title, stage: "CLOSED", close_reason: "completed", origin: "factory", created_at: iso(merged - took), updated_at: iso(merged), ...over } as WorkItem);
      let t = merged - took;
      for (const [hours, tokens, cost] of runSpecs) {
        const runId = `r${++n}` as RunId;
        runs.push({ id: runId, work_item_id: id, kind: "implement", status: "succeeded", outcome: tokens === null ? null : ok(tokens, cost), created_at: iso(t), started_at: iso(t), finished_at: iso(t + hours * HOUR), not_before: null, session_tokens: null } as Run);
        attempts.push({ run_id: runId, attempt: 1, worker_id: null, status: "succeeded", started_at: iso(t), finished_at: iso(t + hours * HOUR), error_code: null, failure_class: null, tokens: tokens ?? 0 });
        t += hours * HOUR;
      }
      merges.push(evaluation(id, null, merged, { title }));
      return id;
    },
    /** A merge evaluation only (no item, so not a finished item), of `tier`, merged `mergedAgo` ago. */
    merged(tier: Tier | null, mergedAgo: number, over: Partial<MergeEvaluation> = {}) {
      merges.push(evaluation(`wi_${++n}` as WorkItemId, tier, ago(mergedAgo), over));
      merges.sort((a, b) => a.merged_at.localeCompare(b.merged_at));
    },
    /** An ask of `reason` on item `id`, `askedAgo` ago, answered `after` later by a state change of `answer` (null: unanswered). */
    asked(id: WorkItemId, reason: string, askedAgo: number, answer: { reason: string; after: number } | null) {
      const at = ago(askedAgo);
      const row = (version: number, ms: number, r: string, detail: StateChange["detail"]) =>
        ({ id: `sc_${++n}` as StateChangeId, work_item_id: id, version, at: iso(ms), actor: { kind: "system", id: "system:test" }, reason: r, changes: {}, detail }) as StateChange;
      const version = changes.filter((c) => c.work_item_id === id).length + 2;
      changes.push(row(version, at, reason, { ask_reason: reason, ask_tier: 2 }));
      if (answer) changes.push(row(version + 1, at + answer.after, answer.reason, null));
    },
    /** Marks the merge of item `id` reverted. */
    reverted(id: WorkItemId) {
      const i = merges.findIndex((m) => m.work_item_id === id);
      merges[i] = { ...merges[i]!, reverted: 1 };
    },
    /** A `workers` setting change `changedAgo` ago. */
    workers(changedAgo: number, old_value: string | null, new_value: string | null) {
      settings.push({ seq: ++n, key: "workers", project: "", old_value, new_value, actor: "me", at: iso(ago(changedAgo)) });
    },
    /** A stored global override of `key` (`factory settings set`). */
    override(key: string, value: string) {
      overrides.push({ key, project: "", value, set_by: "local:me", set_at: iso(ago(DAY)) });
    },
    /** Every run of item `id` reports it changed `files`. */
    touched(id: WorkItemId, files: string[]) {
      for (const r of runs) if (r.work_item_id === id && r.outcome?.status === "succeeded") r.outcome = { ...r.outcome, data: { ...r.outcome.data, files } };
    },
    closed(close_reason: WorkItem["close_reason"], closedAgo: number) {
      const id = `wi_${++n}` as WorkItemId;
      items.set(id, { id, title: "x", stage: "CLOSED", close_reason, origin: "factory", created_at: iso(ago(closedAgo + HOUR)), updated_at: iso(ago(closedAgo)) } as WorkItem);
    },
  };
}

function deps(store: FactoryStore): UiDeps {
  const clock = new FakeClock(NOW);
  return { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock) };
}

async function get(d: UiDeps, query = "") {
  const r = await respond(d, { method: "GET", url: `/api/v1/efficiency${query}`, host: "127.0.0.1:4310" });
  return { status: r.status, body: JSON.parse(r.body!) as Record<string, any> };
}

describe("GET /api/v1/efficiency", () => {
  it.each([["24h", DAY], ["7d", 7 * DAY], ["30d", 30 * DAY], ["90d", 90 * DAY]])("answers range=%s with the capacity, wait, failure and file blocks", async (range, ms) => {
    const f = fakeStore();
    f.workers(100 * DAY, "1", "2"); // 2 lanes all through every range
    f.finished("G", HOUR, 3 * HOUR, [[2, 10, 1]]); // one implement run, busy 4h to 2h ago
    const { status, body } = await get(deps(f.store), `?range=${range}`);
    expect(status).toBe(200);
    expect(body.range.from).toBe(iso(ago(ms)));
    expect(body.capacity.available_lane_hours).toBeCloseTo((2 * ms) / HOUR);
    expect(body.capacity.busy_lane_hours).toBeCloseTo(2);
    expect(body.capacity.busy_by_kind).toEqual({ implement: 2 });
    expect(body.capacity.hours[0].start).toBe(iso(ago(ms)));
    expect(body.capacity.test_slots).toBe("not recorded");
    expect(body.run_waits.causes.paused).toBe("not recorded");
    expect(body.failures).toMatchObject({ by_code: [], merged: 1, asks_per_merged: 0, retries_per_merged: 0, tokens_per_merged: { p50: 10, p90: 10 } });
    expect(body.files.other_outcomes).toBe("not recorded");
    expect(body.hotspots).toMatchObject({ files: [] });
    expect(typeof body.hotspots.threshold).toBe("number");
    // The existing fields stay.
    expect(body.period.finished).toBe(1);
    expect(body.hours.total).toBe(1);
  });

  it("says not recorded for lane-hours available when no worker count is known", async () => {
    const f = fakeStore();
    const { body } = await get(deps(f.store), "?range=24h");
    expect(body.capacity.available_lane_hours).toBe("not recorded");
    expect(body.run_waits.causes.lanes_busy).toBe("not recorded");
  });

  it("counts finished items by merge time in 24 hourly, 14 daily and 8 weekly bars with totals", async () => {
    const f = fakeStore();
    f.finished("A", HOUR / 4, DAY, [[1, 10, 1]]); // this hour
    f.finished("B", 3 * HOUR, DAY, [[1, 10, 1]]); // today
    f.finished("C", 2 * DAY, DAY, [[1, 10, 1]]); // this week, not the last 24 hours
    f.finished("D", 10 * DAY, DAY, [[1, 10, 1]]); // last week
    f.finished("E", 30 * DAY, DAY, [[1, 10, 1]]); // weeks ago, not in the 14 days
    f.finished("F", 20 * WEEK, DAY, [[1, 10, 1]]); // older than the 8 weeks
    const { status, body } = await get(deps(f.store));
    expect(status).toBe(200);
    expect(body.hours.bars).toHaveLength(24);
    expect(body.hours.bars.at(-1)).toEqual({ start: "2026-11-20T12:00:00.000Z", count: 1 });
    expect(body.hours.total).toBe(2);
    expect(body.days.bars).toHaveLength(14);
    expect(body.days.total).toBe(4);
    expect(body.weeks.bars).toHaveLength(8);
    expect(body.weeks.bars.at(-1).start).toBe("2026-11-16T00:00:00.000Z");
    expect(body.weeks.total).toBe(5);
    // The default period: the last 7 days (A, B, C), against the 7 days before (D).
    expect(body.range).toEqual({ from: "2026-11-13T12:30:00.000Z", to: NOW, previous_from: "2026-11-06T12:30:00.000Z" });
    expect(body.period.finished).toBe(3);
    expect(body.period.finished_change).toBe(200);
  });

  it("gives the period's change from the period of the same length before, none when that one had nothing", async () => {
    const f = fakeStore();
    // The 7 days before: 2 items of 10 h total and 1000 tokens each. The last 7 days: 1 item of 8.2 h and 820 tokens.
    f.finished("L1", WEEK + 2 * HOUR, 10 * HOUR, [[2, 1000, 1]]);
    f.finished("L2", WEEK + 3 * HOUR, 10 * HOUR, [[2, 1000, 2]]);
    f.finished("T1", HOUR, 8.2 * HOUR, [[2, 820, 3]]);
    const last = (await get(deps(f.store), "?from=2026-11-12T12:30:00.000Z&to=2026-11-19T12:30:00.000Z")).body.period;
    const cur = (await get(deps(f.store))).body.period;
    expect(last.finished).toBe(2);
    expect(last.finished_change).toBeNull();
    expect(last.tokens.median_change).toBeNull();
    expect(cur.finished_change).toBe(-50);
    expect(cur.tokens).toMatchObject({ median: 820, median_change: -18, p90_change: -18 });
    expect(cur.total).toMatchObject({ median: 29_520_000, median_change: -18 }); // 8.2 hours
    expect(cur.agent).toMatchObject({ median: 2 * HOUR, median_change: 0 });
    expect(last.costliest.map((i: any) => i.title)).toEqual(["L2", "L1"]);
  });

  it("takes a preset or custom duration and compares with the period of the same length just before it", async () => {
    const f = fakeStore();
    f.finished("recent", 10 * HOUR, DAY, [[1, 400, 1]]);
    f.finished("day 2", 30 * HOUR, DAY, [[1, 800, 1]]);
    f.finished("old", 40 * DAY, DAY, [[1, 100, 1]]);
    f.finished("older", 80 * DAY, DAY, [[1, 100, 1]]);
    const day = (await get(deps(f.store), "?range=24h")).body;
    expect(day.range.from).toBe("2026-11-19T12:30:00.000Z");
    expect(day.period).toMatchObject({ finished: 1, finished_change: 0 });
    expect(day.period.tokens).toMatchObject({ median: 400, median_change: -50 });
    // A custom 36 hours holds both recent items; the 36 hours before hold none.
    const custom = (await get(deps(f.store), "?range=36h")).body;
    expect(custom.range).toMatchObject({ from: "2026-11-19T00:30:00.000Z", previous_from: "2026-11-17T12:30:00.000Z" });
    expect(custom.period).toMatchObject({ finished: 2, finished_change: null });
    expect(custom.period.tokens.median).toBe(600);
    // 90 days holds all four, against nothing before.
    expect((await get(deps(f.store), "?range=90d")).body.period.finished).toBe(4);
    // 45 days: 3 items, against 1 in the 45 days before.
    expect((await get(deps(f.store), "?range=45d")).body.period).toMatchObject({ finished: 3, finished_change: 200 });
  });

  it("cuts a to later than now at now and answers 400 for a bad, empty or too long period", async () => {
    const f = fakeStore();
    const cut = await get(deps(f.store), "?from=2026-11-16T00:00:00.000Z&to=2026-11-23T00:00:00.000Z");
    expect(cut.status).toBe(200);
    expect(cut.body.range).toMatchObject({ from: "2026-11-16T00:00:00.000Z", to: NOW });
    expect((await get(deps(f.store), "?range=365d")).status).toBe(200);
    for (const q of ["range=0h", "range=366d", "range=8761h", "range=1.5d", "range=7w", "range=-1d", "range=", "from=yesterday", "to=2026-11-20T00:00:00.000Z",
      "range=7d&from=2026-11-01T00:00:00.000Z", "from=2026-11-21T00:00:00.000Z", "from=2026-11-10T00:00:00.000Z&to=2026-11-09T00:00:00.000Z", "from=2025-11-01T00:00:00.000Z"]) {
      const r = await get(deps(f.store), `?${q}`);
      expect(r.status, q).toBe(400);
      expect(r.body.error, q).toBeTruthy();
    }
  });

  it("shows the not-counted numbers: runs without usage, items without timing, and the items left out", async () => {
    const f = fakeStore();
    f.finished("ok", HOUR, DAY, [[1, 100, 1]]);
    f.finished("no usage", HOUR, DAY, [[1, 100, 1], [1, null, null]]);
    f.closed("wont_do", DAY);
    f.closed("rejected", DAY);
    f.closed("failed", 2 * DAY);
    f.finished("adopted", HOUR, DAY, [[1, 100, 1]], { origin: "adopted" });
    const { body } = await get(deps(f.store));
    const cur = body.period;
    expect(cur.finished).toBe(2);
    expect(cur.tokens).toMatchObject({ median: 100, not_counted: 1 });
    expect(body.runs_without_usage).toBe(1);
    expect(body.left_out).toEqual({ total: 3, cancelled: 1, rejected: 1, failed: 1 });
  });

  it("lists the week's slowest and costliest items with their titles through the Withholder", async () => {
    const f = fakeStore();
    f.finished("Fast", HOUR, HOUR * 2, [[1, 10, 5]]);
    f.finished(`Slow ${SECRET}`, HOUR, DAY, [[1, 10, 1]]);
    const { body } = await get(deps(f.store));
    const cur = body.period;
    expect(cur.slowest.map((i: any) => i.title)).toEqual(["[withheld: github_token]", "Fast"]);
    expect(cur.costliest.map((i: any) => i.title)).toEqual(["Fast", "[withheld: github_token]"]);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("gives each week's human touches per merged item, median hours waiting on the owner and revert rate; a week with no asks has no data", async () => {
    const f = fakeStore();
    const a = f.finished("A", HOUR, DAY, [[1, 10, 1]]);
    const b = f.finished("B", 2 * HOUR, DAY, [[1, 10, 1]]);
    f.asked(a, "spec_pending", DAY - HOUR, { reason: "spec_approved", after: 2 * HOUR });
    f.asked(a, "run_failed", 10 * HOUR, { reason: "retry_requested", after: 4 * HOUR });
    f.asked(b, "max_loops", 8 * HOUR, null);
    f.reverted(b);
    f.finished("L", WEEK + HOUR, DAY, [[1, 10, 1]]); // the 7 days before: merged, no ask
    const cur = (await get(deps(f.store))).body.period;
    const last = (await get(deps(f.store), "?from=2026-11-06T12:30:00.000Z&to=2026-11-13T12:30:00.000Z")).body.period;
    expect(cur.owner).toEqual({ merged: 2, asks: 3, touches_per_merged: 1.5, wait_hours_median: 3, revert_rate: 0.5, reverted_or_fixed: 1 });
    expect(last.owner).toMatchObject({ merged: 1, asks: 0, touches_per_merged: null, wait_hours_median: null, revert_rate: 0 });
  });

  it("carries the per-tier merge record and rule result, tiers 1 to 5 then untiered, the same as factory stats", async () => {
    const f = fakeStore();
    for (let i = 0; i < 50; i++) f.merged(2, 60 * DAY + i * HOUR); // old: in the rule's sample only
    f.merged(2, DAY, { fixed_forward: 1, explicit: { ...noVerdicts(), changes: 1, accept: 2 } });
    f.merged(4, DAY);
    f.merged(null, 2 * DAY, { critical: 1, explicit: { ...noVerdicts(), reject: 1 } });
    const { body } = await get(deps(f.store));
    expect(body.merges.map((r: any) => r.tier)).toEqual([1, 2, 3, 4, 5, null]);
    expect(body.merges[1]).toEqual({
      tier: 2, merged: 1, reverted_or_fixed: 1, not_accept: 1, audited: 0, answered: 0, rejected: 0, sample: 50, sample_bad: 1, sample_critical: 0, rule: "met", qualifies: true,
    });
    expect(body.merges[3]).toMatchObject({ tier: 4, merged: 1, rule: "never", qualifies: false });
    expect(body.merges[5]).toMatchObject({ tier: null, merged: 1, not_accept: 1, sample_critical: 1, rule: "too_few", qualifies: false });
    expect(body.merges[0]).toMatchObject({ tier: 1, merged: 0, sample: 0, rule: "too_few", qualifies: false });
  });

  it("adds the flow figures over the range asked for: lead time, time per stage, and the waits by cause, no data as null", async () => {
    const f = fakeStore();
    f.finished("A", HOUR, 4 * HOUR, [[1, 10, 1]]);
    f.finished("B", 3 * DAY, 2 * HOUR, [[1, 10, 1]]); // outside 24h
    const day = (await get(deps(f.store), "?range=24h")).body;
    expect(day.flow.lead).toEqual({ p50: 4 * HOUR, p90: 4 * HOUR });
    expect(day.flow.waits.finished.hours).toBe(4);
    expect(day.flow.waits.finished.causes.running).toMatchObject({ hours: 1, counted: true });
    expect(day.flow.waits.finished.causes.dependency).toBeNull();
    expect(day.flow.waits.open.causes.owner).toBeNull();
    const week = (await get(deps(f.store), "?range=7d")).body;
    expect(week.flow.lead).toEqual({ p50: 3 * HOUR, p90: 4 * HOUR });
  });

  it("lists the hotspot files at or over the stored conflict_hotspot_threshold, else the default", async () => {
    const f = fakeStore();
    f.touched(f.finished("A", HOUR, 3 * HOUR, [[1, 10, 1]]), ["src/a.ts", "src/b.ts"]);
    f.touched(f.finished("B", 2 * HOUR, 3 * HOUR, [[1, 10, 1]]), ["src/a.ts"]);
    const before = (await get(deps(f.store))).body;
    expect(before.hotspots).toEqual({ threshold: 3, files: [] });
    f.override("conflict_hotspot_threshold", "2");
    const after = (await get(deps(f.store))).body;
    expect(after.hotspots.threshold).toBe(2);
    expect(after.hotspots.files.map((h: { path: string }) => h.path)).toEqual(["src/a.ts"]);
    expect(after.hotspots.files[0].runs).toBe(2);
  });

  it("is read-only: a POST gets 405", async () => {
    const f = fakeStore();
    const d = deps(f.store);
    expect((await respond(d, { method: "POST", url: "/api/v1/efficiency", host: "127.0.0.1:4310" })).status).toBe(405);
  });
});
