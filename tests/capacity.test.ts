// The capacity, queued-run wait, failure and file figures of the Efficiency read (design 06-efficiency): pure, from
// fixed rows, a fixed period and a fixed `now`.

import { describe, expect, it } from "vitest";
import {
  NOT_RECORDED, RUN_WAIT_CAUSES, busySpans, capacityFigures, failureFigures, fileFigures, fullSpans, queuedRunWait, runWaitFigures, sleepSpans, workerSteps,
} from "../src/core/capacity.js";
import type { WaitInterval } from "../src/core/flow-waits.js";
import type { SettingChange } from "../src/interfaces/factory-store.js";
import type { ClaimDecision, HostSleep, Run, RunAttempt, RunId, RunKind, Timestamp, WorkItemId } from "../src/shared/types.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (h: number) => T0 + h * HOUR;
const iso = (h: number) => new Date(at(h)).toISOString() as Timestamp;
const RANGE = { from: at(0), to: at(4) };
const NOW = at(4);

function change(h: number, old_value: string | null, new_value: string | null, key = "workers"): SettingChange {
  return { seq: h, key, project: "", old_value, new_value, actor: "me", at: iso(h) };
}

function run(id: string, over: Partial<Run> = {}, kind: RunKind = "implement"): Run {
  return { id: id as RunId, work_item_id: "wi_a" as WorkItemId, kind, status: "succeeded", lease: null, outcome: null, not_before: null, started_at: null, finished_at: null, created_at: iso(0), updated_at: iso(0), ...over } as Run;
}

function attempt(runId: string, n: number, from: number, to: number | null, over: Partial<RunAttempt> = {}): RunAttempt {
  return { run_id: runId as RunId, attempt: n, worker_id: null, status: to === null ? "running" : "succeeded", started_at: iso(from), finished_at: to === null ? null : iso(to), error_code: null, failure_class: null, tokens: 0, ...over };
}

const byId = (runs: Run[]) => new Map(runs.map((r) => [r.id, r]));

describe("capacity", () => {
  // 1 lane for hours 0–2, then 2 lanes: 1 + 1 + 2 + 2 = 6 lane-hours available.
  const steps = workerSteps([change(2, "1", "2"), change(1, "5", "5", "max_diff_files")]);

  it("sums workers × time from the setting changes, and busy from the live attempts only", () => {
    const runs = [run("r1"), run("r2", {}, "review"), run("r3", { status: "running", lease: { owner: "w" as never, token: 1, expires_at: iso(3) } })];
    // r1 busy 0–2, r2 busy 2.5–3.5; r3 is still `running` but its lease ran out at 3 (before now): not busy.
    const attempts = [attempt("r1", 1, 0, 2), attempt("r2", 1, 2.5, 3.5), attempt("r3", 1, 1, null)];
    const c = capacityFigures(steps, busySpans(attempts, byId(runs), NOW), RANGE, NOW);
    expect(c.available_lane_hours).toBe(6);
    expect(c.busy_lane_hours).toBe(3);
    expect(c.utilization).toBe(0.5);
    expect(c.busy_by_kind).toEqual({ implement: 2, review: 1 });
    expect(c.hours.map((h) => [h.available, h.busy, h.utilization])).toEqual([[1, 1, 1], [1, 1, 1], [2, 0.5, 0.25], [2, 0.5, 0.25]]);
  });

  it("counts a running attempt while its lease is live", () => {
    const runs = [run("r3", { status: "running", lease: { owner: "w" as never, token: 1, expires_at: iso(5) } })];
    const c = capacityFigures(steps, busySpans([attempt("r3", 1, 1, null)], byId(runs), NOW), RANGE, NOW);
    expect(c.busy_lane_hours).toBe(3);
  });

  it("says not recorded when the worker count is not known, and for test slots", () => {
    const c = capacityFigures(workerSteps([]), [], RANGE, NOW);
    expect(c.available_lane_hours).toBe(NOT_RECORDED);
    expect(c.utilization).toBe(NOT_RECORDED);
    expect(c.hours[0]!.available).toBe(NOT_RECORDED);
    expect(c.test_slots).toBe(NOT_RECORDED);
    // With a base, no change at all: the base all through.
    expect(capacityFigures(workerSteps([], { base: 3, cap: 8 }), [], RANGE, NOW).available_lane_hours).toBe(12);
  });

  it("caps an override at the cap and reads a reset as the base", () => {
    const s = workerSteps([change(1, null, "9"), change(3, "9", null)], { base: 1, cap: 4 });
    expect(capacityFigures(s, [], RANGE, NOW).available_lane_hours).toBe(1 + 4 + 4 + 1);
  });
});

describe("queued-run wait", () => {
  const item = (cause: WaitInterval["cause"], from: number, to: number): WaitInterval => ({ from: at(from), to: at(to), stage: "READY", cause, reason: null });

  it("splits a wait on a dependency, then full lanes, between those two causes", () => {
    const steps = workerSteps([], { base: 1, cap: 1 });
    // The run waits 0–3; its item waits on a dependency 0–1; the one lane is busy 1–3 by another run.
    const other = run("busy");
    const full = fullSpans(steps, busySpans([attempt("busy", 1, 1, 3)], byId([other]), NOW), RANGE.from, NOW);
    const r = run("q", { started_at: iso(3), finished_at: iso(4) });
    const w = queuedRunWait(r, [attempt("q", 1, 3, 4)], { item: [item("dependency", 0, 1), item("queued", 1, 4)], asleep: [], full }, RANGE, NOW);
    expect(w.wait_ms).toBe(3 * HOUR);
    expect(w.causes.dependency).toBe(HOUR);
    expect(w.causes.lanes_busy).toBe(2 * HOUR);
    expect(RUN_WAIT_CAUSES.reduce((s, c) => s + w.causes[c], 0)).toBe(w.wait_ms);
  });

  it("gives every cause its share, in order, and the causes add up to the wait", () => {
    // Queued 0–4 (still queued at now): backoff until 0.5, another item block 0.5–1, a hold 1–1.5, asleep 1.5–2,
    // full 2–2.5, nothing 2.5–4. A dependency 3–3.5 too.
    const r = run("q", { status: "queued", not_before: iso(0.5) });
    const decision = { run_id: "q", work_item_id: "wi_a", decision: "approved", held_since: iso(1), at: iso(1.5), shared: [] } as unknown as ClaimDecision;
    const sleep: HostSleep = { worker_id: "w" as never, woke_at: iso(2), gap_ms: 0.5 * HOUR, run_id: null };
    const ctx = { item: [item("owner", 0, 1), item("dependency", 3, 3.5)], decision, asleep: sleepSpans([sleep]), full: [{ from: at(1.5), to: at(2.5) }] };
    const w = queuedRunWait(r, [], ctx, RANGE, NOW);
    expect(w.wait_ms).toBe(4 * HOUR);
    expect(w.causes).toEqual({ backoff: 0.5 * HOUR, dependency: 0.5 * HOUR, item_block: 0.5 * HOUR, overlap_hold: 0.5 * HOUR, paused: 0, host_asleep: 0.5 * HOUR, lanes_busy: 0.5 * HOUR, not_claimed: HOUR });
    expect(RUN_WAIT_CAUSES.reduce((s, c) => s + w.causes[c], 0)).toBe(w.wait_ms);
  });

  it("counts the wait between a failed claim and the retry, clipped to the period", () => {
    const r = run("q", { created_at: iso(-2) });
    const w = queuedRunWait(r, [attempt("q", 1, -1, 1, { status: "failed" }), attempt("q", 2, 2, 3)], { item: [], asleep: [], full: [] }, RANGE, NOW);
    expect(w.wait_ms).toBe(HOUR);
    expect(w.causes.not_claimed).toBe(HOUR);
  });

  it("sums run-hours by cause and kind; paused is not recorded when pause history is not read", () => {
    const zero = Object.fromEntries(RUN_WAIT_CAUSES.map((c) => [c, 0])) as Record<(typeof RUN_WAIT_CAUSES)[number], number>;
    const f = runWaitFigures(
      [
        { run_id: "a" as RunId, kind: "implement", wait_ms: 2 * HOUR, causes: { ...zero, dependency: HOUR, lanes_busy: HOUR } },
        { run_id: "b" as RunId, kind: "review", wait_ms: HOUR, causes: { ...zero, lanes_busy: HOUR } },
        { run_id: "c" as RunId, kind: "review", wait_ms: 0, causes: zero },
      ],
      ["paused"],
    );
    expect(f.runs).toBe(2);
    expect(f.hours).toBe(3);
    expect(f.by_kind).toEqual({ implement: 2, review: 1 });
    expect(f.causes.paused).toBe(NOT_RECORDED);
    expect(f.causes.lanes_busy).toEqual({ hours: 2, by_kind: { implement: 1, review: 1 } });
    expect(f.causes.dependency).toEqual({ hours: 1, by_kind: { implement: 1 } });
    expect(f.causes.backoff).toEqual({ hours: 0, by_kind: {} });
  });
});

describe("failures", () => {
  it("counts failed and reaped attempts by error code and class with worker-hours; asks, retries and tokens per merged item", () => {
    const runs = [run("r1"), run("r2", { work_item_id: "wi_b" as WorkItemId }), run("r3", { work_item_id: "wi_c" as WorkItemId })];
    const attempts = [
      attempt("r1", 1, 0, 1, { status: "failed", error_code: "checks_failed", failure_class: "task" }),
      attempt("r1", 2, 1, 1.5, { status: "lease_expired", error_code: "lease_expired", failure_class: "infra" }),
      attempt("r1", 3, 2, 3),
      attempt("r2", 1, 1, 3, { status: "failed", error_code: "checks_failed", failure_class: "task" }),
      attempt("r2", 2, 3, 3.5),
      // Ended before the period: not counted as a failure.
      attempt("r3", 1, -2, -1, { status: "failed", error_code: "timeout", failure_class: "infra" }),
    ];
    const merged = [
      { work_item_id: "wi_a" as WorkItemId, asks: 1, tokens: 100 },
      { work_item_id: "wi_b" as WorkItemId, asks: 0, tokens: 300 },
      { work_item_id: "wi_d" as WorkItemId, asks: 2, tokens: null },
    ];
    const f = failureFigures(attempts, byId(runs), merged, RANGE);
    expect(f.by_code).toEqual([
      { error_code: "checks_failed", failure_class: "task", count: 2, worker_hours: 3 },
      { error_code: "lease_expired", failure_class: "infra", count: 1, worker_hours: 0.5 },
    ]);
    expect(f.merged).toBe(3);
    expect(f.asks_per_merged).toBe(1);
    // r1: two retries, r2: one; r3 is not a merged item's.
    expect(f.retries_per_merged).toBe(1);
    expect(f.tokens_per_merged).toEqual({ p50: 200, p90: 300 });
  });

  it("gives null, not 0, with no merged item", () => {
    const f = failureFigures([], new Map(), [], RANGE);
    expect(f).toMatchObject({ merged: 0, asks_per_merged: null, retries_per_merged: null, tokens_per_merged: { p50: null, p90: null } });
  });
});

describe("files", () => {
  it("ranks files by runs that touched them, by merged items and by overlap holds", () => {
    const ok = (files: unknown) => ({ status: "succeeded" as const, summary: "", data: { files } });
    const runs = [
      run("r1", { finished_at: iso(1), outcome: ok(["src/a.ts", "src/b.ts"]) }),
      run("r2", { finished_at: iso(2), outcome: ok(["src/a.ts"]) }),
      run("r3", { finished_at: iso(-1), outcome: ok(["src/old.ts"]) }),
      run("r4", { finished_at: iso(2), outcome: { status: "failed", error_code: "x", detail: "", infra: false } }),
    ];
    const merged = [{ pr_files: ["src/b.ts", "docs/x.md"] }, { pr_files: ["src/b.ts"] }, { pr_files: null }];
    const hold = (h: number, paths: string[], decision = "held") => ({ decision, at: iso(h), shared: paths.map((path) => ({ path })) }) as unknown as ClaimDecision;
    const decisions = [hold(1, ["src/core/x.ts"]), hold(2, ["src/core/x.ts", "src/y.ts"]), hold(3, ["src/z.ts"], "overlap_allowed"), hold(-1, ["src/old.ts"])];
    const f = fileFigures(runs, merged, decisions, RANGE);
    expect(f.by_runs).toEqual([{ path: "src/a.ts", count: 2 }, { path: "src/b.ts", count: 1 }]);
    expect(f.by_merged).toEqual([{ path: "src/b.ts", count: 2 }, { path: "docs/x.md", count: 1 }]);
    expect(f.in_holds).toEqual([{ path: "src/core/x.ts", count: 2 }, { path: "src/y.ts", count: 1 }]);
    expect(f.other_outcomes).toBe(NOT_RECORDED);
  });
});
