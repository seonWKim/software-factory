// The counting rules of efficiency (design 06-efficiency): every run of a finished item adds its tokens (retries
// too); cancelled, rejected and failed items are left out and counted apart; a run without stored usage leaves its
// item out of the token figures, counted apart, never added as 0; median and nearest-rank 90th percentile; the figures
// cover the range asked for and compare with the range of the same length before it; the trend steps through it.

import { describe, expect, it } from "vitest";
import { type FinishedItem, type TrackedItem, change, flowFigures, hotspotFiles, itemFigures, median, ownerFigures, p90, runHasUsage, summarizeEfficiency } from "../src/core/efficiency.js";
import type { TimeRange } from "../src/core/time-range.js";
import type { CloseReason, Run, RunKind, RunOutcome, StateChange, Timestamp, WorkItem, WorkItemId } from "../src/shared/types.js";

const NOW = Date.parse("2026-11-20T12:30:00.000Z"); // a Friday; its ISO week starts 2026-11-16
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString() as Timestamp;
const DAY = 24 * HOUR;
/** The last `ms` up to NOW. */
const last = (ms: number): TimeRange => ({ from: NOW - ms, to: NOW });
const WEEK7 = last(7 * DAY);

const usage = (tokens: number, cost_usd: number | null = null) => ({ input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd, model: null });
const ok = (tokens: number, cost: number | null = null): RunOutcome => ({ status: "succeeded", summary: "ok", data: { tokens, usage: usage(tokens, cost) } });

function item(id: string, created: number, over: Partial<WorkItem> = {}): WorkItem {
  return { id: id as WorkItemId, title: `Item ${id}`, stage: "CLOSED", close_reason: "completed", origin: "factory", created_at: iso(created), updated_at: iso(created), ...over } as WorkItem;
}

let n = 0;
function run(itemId: string, start: number, end: number, outcome: RunOutcome | null, kind: RunKind = "implement"): Run {
  return { id: `r${++n}`, work_item_id: itemId as WorkItemId, kind, outcome, started_at: iso(start), finished_at: iso(end), session_tokens: null } as Run;
}

function finished(id: string, created: number, merged: number, runs: Run[]): FinishedItem {
  return { item: item(id, created), merged_at: iso(merged), runs };
}

describe("efficiency counting rules", () => {
  it("adds the tokens of every run of an item: a retry adds its tokens", () => {
    const t0 = NOW - 5 * HOUR;
    const f = itemFigures(finished("a", t0, NOW - HOUR, [run("a", t0, t0 + HOUR, ok(1000, 1)), run("a", t0 + 2 * HOUR, t0 + 3 * HOUR, ok(500, 0.5)), run("a", t0 + 3 * HOUR, t0 + 3.5 * HOUR, ok(200), "review")]));
    expect(f.tokens).toBe(1700);
    expect(f.cost_usd).toBe(1.5);
    expect(f.total_ms).toBe(4 * HOUR);
    expect(f.agent_ms).toBe(2.5 * HOUR);
    expect(f.waiting_ms).toBe(1.5 * HOUR);
  });

  it("leaves a cancelled (won't do) item out of the finished figures and counts it apart", () => {
    const done = finished("a", NOW - 3 * HOUR, NOW - HOUR, [run("a", NOW - 3 * HOUR, NOW - 2 * HOUR, ok(100))]);
    const closed = (id: string, close_reason: CloseReason) => item(id, NOW - 10 * HOUR, { close_reason, updated_at: iso(NOW - 2 * HOUR) });
    const e = summarizeEfficiency([done], [closed("b", "wont_do"), closed("c", "duplicate"), closed("d", "rejected"), closed("e", "failed"), closed("f", "completed")], NOW, WEEK7);
    const week = e.period;
    expect(week.finished).toBe(1);
    expect(e.weeks.total).toBe(1);
    expect(e.left_out).toEqual({ total: 4, cancelled: 2, rejected: 1, failed: 1 });
  });

  it("counts a run without usage apart: the item is not in the token figures, and its tokens are not 0", () => {
    const t0 = NOW - 10 * HOUR;
    const bare = run("b", t0, t0 + HOUR, { status: "failed", error_code: "x", detail: "x", infra: true });
    expect(runHasUsage(bare)).toBe(false);
    expect(runHasUsage(run("b", t0, t0, null))).toBe(false);
    const a = finished("a", t0, NOW - HOUR, [run("a", t0, t0 + HOUR, ok(1000))]);
    const b = finished("b", t0, NOW - HOUR, [run("b", t0, t0 + HOUR, ok(9000)), bare]);
    expect(itemFigures(b).tokens).toBeNull();
    expect(itemFigures(b).runs_without_usage).toBe(1);
    const e = summarizeEfficiency([a, b], [], NOW, WEEK7);
    const week = e.period;
    expect(week.tokens).toMatchObject({ median: 1000, p90: 1000, not_counted: 1 });
    expect(e.runs_without_usage).toBe(1);
  });

  it("leaves an item with a run missing a start or finish out of the time figures, counted apart", () => {
    const t0 = NOW - 10 * HOUR;
    const untimed = { ...run("b", t0, t0 + HOUR, ok(10)), started_at: null };
    const e = summarizeEfficiency([finished("a", t0, NOW - HOUR, [run("a", t0, t0 + HOUR, ok(10))]), finished("b", t0, NOW - HOUR, [untimed])], [], NOW, WEEK7);
    const week = e.period;
    expect(week.agent).toMatchObject({ median: HOUR, not_counted: 1 });
    expect(week.total.not_counted).toBe(1);
  });

  it("median, nearest-rank 90th percentile, and the change from the week before", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(9);
    expect(p90([5])).toBe(5);
    expect(p90([])).toBeNull();
    expect(change(82, 100)).toBe(-18);
    expect(change(105, 100)).toBe(5);
    expect(change(5, 0)).toBeNull();
    expect(change(5, null)).toBeNull();
  });

  it("counts by merge time in hourly, daily and weekly bars ending now; a period with nothing shows no data", () => {
    const e = summarizeEfficiency([finished("a", NOW - 50 * HOUR, NOW - 30 * 60_000, []), finished("b", NOW - 50 * HOUR, NOW - 26 * HOUR, [])], [], NOW, WEEK7);
    expect(e.hours.bars[e.hours.bars.length - 1]).toEqual({ start: "2026-11-20T12:00:00.000Z", count: 1 });
    expect(e.hours.total).toBe(1);
    expect(e.days.bars.at(-1)!.start).toBe("2026-11-20T00:00:00.000Z");
    expect(e.days.total).toBe(2);
    expect(e.weeks.bars.at(-1)!.start).toBe("2026-11-16T00:00:00.000Z");
    expect(e.period.finished).toBe(2);
    const empty = summarizeEfficiency([finished("a", NOW - 50 * HOUR, NOW - 30 * 60_000, [])], [], NOW - 2 * DAY, last(HOUR)).period;
    expect(empty.finished).toBe(0);
    expect(empty.tokens.median).toBeNull();
    expect(empty.total.p90).toBeNull();
  });

  it("owner figures: asks per merged item, the median wait in hours and the revert rate; no asks give no data, never 0", () => {
    const sc = (version: number, at: number, reason: string, detail: StateChange["detail"] = null) =>
      ({ work_item_id: "a" as WorkItemId, version, at: iso(at), reason, changes: {}, detail }) as StateChange;
    const asked = [sc(2, NOW - 5 * HOUR, "spec_pending", { ask_reason: "spec_pending", ask_tier: 1 }), sc(3, NOW - 4 * HOUR, "spec_approved")];
    expect(ownerFigures([{ changes: asked, reverted_or_fixed: false }, { changes: [], reverted_or_fixed: true }])).toEqual({
      merged: 2, asks: 1, touches_per_merged: 0.5, wait_hours_median: 1, revert_rate: 0.5, reverted_or_fixed: 1,
    });
    expect(ownerFigures([{ changes: [sc(2, NOW, "triaged")], reverted_or_fixed: false }])).toMatchObject({ asks: 0, touches_per_merged: null, wait_hours_median: null, revert_rate: 0 });
    expect(ownerFigures([])).toMatchObject({ touches_per_merged: null, wait_hours_median: null, revert_rate: null });
    const a = { ...finished("a", NOW - 10 * HOUR, NOW - HOUR, []), changes: asked };
    expect(summarizeEfficiency([a], [], NOW, WEEK7).period.owner).toMatchObject({ merged: 1, asks: 1, touches_per_merged: 1, wait_hours_median: 1 });
    expect(summarizeEfficiency([a], [], NOW, { from: NOW - 30 * HOUR, to: NOW - 2 * HOUR }).period.owner).toMatchObject({ merged: 0, touches_per_merged: null, wait_hours_median: null, revert_rate: null });
  });

  it("covers only the items merged in the range and compares with the range of the same length just before it", () => {
    const tok = (id: string, mergedAgo: number, tokens: number) => finished(id, NOW - mergedAgo - HOUR, NOW - mergedAgo, [run(id, NOW - mergedAgo - HOUR, NOW - mergedAgo, ok(tokens))]);
    // Last 30 days: 2 items of 500 tokens. The 30 days before: 1 item of 1000. Older: left out of both.
    const items = [tok("a", DAY, 500), tok("b", 29 * DAY, 500), tok("c", 31 * DAY, 1000), tok("d", 61 * DAY, 9000)];
    const p = summarizeEfficiency(items, [], NOW, last(30 * DAY)).period;
    expect(p.finished).toBe(2);
    expect(p.finished_change).toBe(100);
    expect(p.tokens).toMatchObject({ median: 500, median_change: -50 });
    // The same items over the last 7 days: only a; the 7 days before had none, so no change.
    const w = summarizeEfficiency(items, [], NOW, WEEK7).period;
    expect(w.finished).toBe(1);
    expect(w.tokens.median_change).toBeNull();
  });

  it("steps the trend by hour up to 2 days, by day up to 60 days, else by week, each step the medians of its items", () => {
    const tok = (id: string, mergedAgo: number, tokens: number) => finished(id, NOW - mergedAgo - HOUR, NOW - mergedAgo, [run(id, NOW - mergedAgo - HOUR, NOW - mergedAgo, ok(tokens))]);
    const items = [tok("a", 30 * 60_000, 100), tok("b", 20 * 60_000, 300), tok("c", 3 * DAY + HOUR, 50)];
    const hourly = summarizeEfficiency(items, [], NOW, last(24 * HOUR)).period.trend!;
    expect(hourly.step).toBe("hour");
    expect(hourly.points).toHaveLength(24);
    expect(hourly.points.at(-1)).toMatchObject({ finished: 2, tokens: 200, agent: HOUR });
    expect(hourly.points[0]).toMatchObject({ finished: 0, tokens: null, total: null });
    const daily = summarizeEfficiency(items, [], NOW, last(30 * DAY)).period.trend!;
    expect(daily.step).toBe("day");
    expect(daily.points).toHaveLength(30);
    expect(daily.points.at(-4)).toMatchObject({ finished: 1, tokens: 50 });
    const weekly = summarizeEfficiency(items, [], NOW, last(90 * DAY)).period.trend!;
    expect(weekly.step).toBe("week");
    expect(weekly.points).toHaveLength(13); // 12 whole weeks and the last 6 days
    expect(weekly.points.at(-1)).toMatchObject({ finished: 3 });
  });

  it("flow: lead time and time per stage p50/p90 and the waits by cause of the items finished in the range", () => {
    const sc = (id: string, version: number, at: number, changes: StateChange["changes"]): StateChange =>
      ({ id: `sc${id}${version}`, work_item_id: id as WorkItemId, version, at: iso(at), actor: { kind: "system", id: "t" }, reason: "x", changes, detail: null }) as StateChange;
    const life = (id: string, created: number): FinishedItem => ({
      ...finished(id, created, created + 10 * HOUR, []),
      changes: [
        sc(id, 1, created + 2 * HOUR, { stage: { from: "NEW", to: "READY" } }),
        sc(id, 2, created + 3 * HOUR, { stage: { from: "READY", to: "RUNNING" } }),
        sc(id, 3, created + 6 * HOUR, { stage: { from: "RUNNING", to: "REVIEW" }, blocked_on: { from: "none", to: "human" }, blocked_reason: { from: null, to: "merge_pending" } }),
      ],
    });
    const old = { ...finished("z", NOW - 30 * DAY, NOW - 29 * DAY, []), changes: [] };
    const f = flowFigures([life("a", NOW - 20 * HOUR), life("b", NOW - 15 * HOUR), old], [], last(DAY), NOW);
    expect(f.lead).toEqual({ p50: 10 * HOUR, p90: 10 * HOUR });
    expect(f.cycle).toEqual({ NEW: { p50: 2 * HOUR, p90: 2 * HOUR }, READY: { p50: HOUR, p90: HOUR }, RUNNING: { p50: 3 * HOUR, p90: 3 * HOUR }, REVIEW: { p50: 4 * HOUR, p90: 4 * HOUR } });
    const w = f.waits.finished;
    expect(w.hours).toBe(20);
    expect(w.causes.owner).toEqual({ hours: 8, share: 0.4, counted: true });
    expect(w.owner_reasons).toEqual({ merge_pending: 8 });
    expect(w.causes.dependency).toBeNull();
    expect(w.causes.main_red).toBeNull();
  });

  it("flow: the open items' waits are clipped to the range; with no item every figure is no data", () => {
    const open: TrackedItem = { item: item("o", NOW - 5 * DAY, { stage: "READY", close_reason: null }), runs: [], changes: [] };
    const f = flowFigures([], [open], last(DAY), NOW);
    expect(f.waits.open.causes.queued).toEqual({ hours: 24, share: 1, counted: true });
    expect(f.waits.finished.causes.queued).toBeNull();
    expect(f.lead).toEqual({ p50: null, p90: null });
    expect(f.cycle.REVIEW).toEqual({ p50: null, p90: null });
    expect(summarizeEfficiency([], [], NOW, last(DAY), [open]).flow.waits.open.hours).toBe(24);
  });

  it("the range sets the left-out count too: a close before it is not counted", () => {
    const closedAt = (id: string, ago: number) => item(id, NOW - ago - HOUR, { close_reason: "rejected", updated_at: iso(NOW - ago) });
    const e = summarizeEfficiency([], [closedAt("a", HOUR), closedAt("b", 3 * DAY)], NOW, last(DAY));
    expect(e.left_out).toEqual({ total: 1, cancelled: 0, rejected: 1, failed: 0 });
  });
});

describe("hotspotFiles", () => {
  const list = (...xs: [string, number][]) => xs.map(([path, count]) => ({ path, count }));
  it("lists the files at or above the threshold, most runs first, with their merged items and holds", () => {
    const rows = hotspotFiles({
      by_runs: list(["a.ts", 5], ["b.ts", 3], ["c.ts", 2]),
      by_merged: list(["b.ts", 4]),
      in_holds: list(["a.ts", 1]),
    }, 3);
    expect(rows).toEqual([
      { path: "a.ts", runs: 5, merged_items: 0, holds: 1 },
      { path: "b.ts", runs: 3, merged_items: 4, holds: 0 },
    ]);
  });
  it("leaves a count unknown (null, never 0) when the list it is read from is full and lacks the path", () => {
    const full = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, count: 9 - i }));
    const rows = hotspotFiles({ by_runs: list(["a.ts", 4]), by_merged: full, in_holds: [] }, 3);
    expect(rows).toEqual([{ path: "a.ts", runs: 4, merged_items: null, holds: 0 }]);
  });
});
