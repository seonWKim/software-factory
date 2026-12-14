// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EfficiencyView } from "../web/src/api/efficiency.js";
import { en } from "../web/src/i18n/en.js";

// Health's Efficiency tab, where the time went (design 06-efficiency): five CardSections in the Efficiency card, in
// order: Where waiting went, Lanes, Why queued runs waited, Failures, Hotspot files. Every number is also text, a
// section with no data shows an EmptyState, a null figure never reads 0, and only token classes colour anything.

const EFFICIENCY_MODULE = "../web/src/views/efficiency.js";
const { EfficiencyTab } = (await import(/* @vite-ignore */ EFFICIENCY_MODULE)) as { EfficiencyTab: FunctionComponent };

const SLOW = { timeout: 5_000 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fig = { median: null, p90: null, median_change: null, p90_change: null, not_counted: 0 };
const TITLES = ["Where waiting went", "Lanes", "Why queued runs waited", "Failures", "Hotspot files"];

const base: EfficiencyView = {
  as_of: "2026-11-20T12:30:00.000Z",
  hours: { bars: [], total: 0 }, days: { bars: [], total: 0 }, weeks: { bars: [], total: 0 },
  range: { from: "2026-11-13T12:30:00.000Z", to: "2026-11-20T12:30:00.000Z", previous_from: "2026-11-06T12:30:00.000Z" },
  period: {
    finished: 0, finished_change: null, tokens: fig, total: fig, agent: fig, waiting: fig,
    owner: { merged: 0, asks: 0, touches_per_merged: null, wait_hours_median: null, revert_rate: null, reverted_or_fixed: 0 },
    slowest: [], costliest: [], trend: { step: "day", points: [] },
  },
  left_out: { total: 0, cancelled: 0, rejected: 0, failed: 0 },
  runs_without_usage: 0,
  merges: [],
  flow: { waits: { open: { hours: 0, causes: {} } } },
  capacity: { available_lane_hours: "not recorded", busy_lane_hours: 0, utilization: "not recorded", hours: [], busy_by_kind: {} },
  run_waits: { runs: 0, hours: 0, causes: {} },
  failures: { by_code: [] },
  hotspots: { threshold: 3, files: [] },
};

const full: EfficiencyView = {
  ...base,
  flow: { waits: { open: { hours: 12, causes: {
    owner: { hours: 9, share: 0.75, counted: true },
    queued: { hours: 3, share: 0.25, counted: true },
    dependency: null,
    phases_open: { hours: 5, share: null, counted: false },
  } } } },
  capacity: {
    available_lane_hours: 48, busy_lane_hours: 12, utilization: 0.25,
    hours: [
      { start: "2026-11-20T10:00:00.000Z", available: 2, busy: 1.5, utilization: 0.75 },
      { start: "2026-11-20T11:00:00.000Z", available: 2, busy: 0, utilization: 0 },
    ],
    busy_by_kind: { implement: 10, review: 2 },
  },
  run_waits: { runs: 4, hours: 6, causes: {
    backoff: { hours: 0, by_kind: {} },
    lanes_busy: { hours: 4.5, by_kind: { implement: 4.5 } },
    overlap_hold: { hours: 1.5, by_kind: { implement: 1.5 } },
    paused: "not recorded",
  } },
  failures: { by_code: [
    { error_code: "lease_expired", failure_class: null, count: 3, worker_hours: 1.5 },
    { error_code: "tests_failed", failure_class: "check", count: 1, worker_hours: 0.5 },
  ] },
  hotspots: { threshold: 3, files: [
    { path: "src/compose.ts", runs: 7, merged_items: 2, holds: 1 },
    { path: "src/core/types.ts", runs: 3, merged_items: null, holds: 0 },
  ] },
};

let answer: EfficiencyView;

beforeEach(() => {
  answer = base;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith("/api/v1/efficiency?") ? json(200, answer) : json(404, { error: "Not found." }))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function show(): Promise<HTMLElement> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(EfficiencyTab)));
  const card = await screen.findByRole("region", { name: "Efficiency" }, SLOW);
  await within(card).findByText("Where waiting went", undefined, SLOW);
  return card;
}

/** A CardSection: the box of its h3 title. */
const section = (card: HTMLElement, title: string): HTMLElement => within(card).getByRole("heading", { level: 3, name: title }).closest("div.mt-6")! as HTMLElement;

describe("Efficiency tab: where the time went", () => {
  it("has the five sections, in order, after the existing ones", async () => {
    answer = full;
    const card = await show();
    const titles = [...card.querySelectorAll("h3")].map((h) => h.textContent ?? "");
    const at = TITLES.map((x) => titles.indexOf(x));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(titles.indexOf("Merges by risk level")).toBeLessThan(at[0]!);
  });

  it("Where waiting went: one bar per cause with its hours and share as text", async () => {
    answer = full;
    const s = section(await show(), "Where waiting went");
    expect(s.querySelectorAll("[data-chart] [data-chart-bar]")).toHaveLength(3);
    expect(s.textContent).toContain("Waiting on you: 9 h, 75% of the waiting");
    expect(s.textContent).toContain("Queued for a worker: 3 h, 25% of the waiting");
    expect(s.textContent).toContain("Phases still open: 5 h, counted on its phases");
    expect(s.textContent).not.toContain("Waiting on another item");
  });

  it("Lanes: utilization in a StatTile, busy lane-hours per kind as text, per hour as bars", async () => {
    answer = full;
    const s = section(await show(), "Lanes");
    const tile = s.querySelector("[data-utilization]")!;
    expect(tile.tagName).toBe("DIV");
    expect(tile.textContent).toContain("Utilization");
    expect(tile.textContent).toContain("25%");
    expect(tile.textContent).toContain("12 of 48 lane-hours busy");
    expect(s.textContent).toContain("Busy lane-hours per kind");
    expect(s.textContent).toContain("implement: 10 h");
    expect(s.textContent).toContain("review: 2 h");
    const chart = s.querySelector('[data-chart="Per hour"]')!;
    expect(chart.querySelectorAll("[data-chart-bar]")).toHaveLength(2);
    expect(s.textContent).toMatch(/1\.5 of 2 lane-hours busy \(75%\)/);
  });

  it("Lanes: an unknown utilization reads not recorded, never 0%", async () => {
    answer = { ...full, capacity: { ...full.capacity, available_lane_hours: "not recorded", utilization: "not recorded" } };
    const tile = section(await show(), "Lanes").querySelector("[data-utilization]")!;
    expect(tile.textContent).toContain("not recorded");
    expect(tile.textContent).not.toContain("0%");
    answer = { ...full, capacity: { ...full.capacity, utilization: null } };
    cleanup();
    const again = section(await show(), "Lanes").querySelector("[data-utilization]")!;
    expect(again.textContent).toContain("no data");
  });

  it("Why queued runs waited: one bar per recorded cause with its hours; an unrecorded cause is said, not drawn", async () => {
    answer = full;
    const s = section(await show(), "Why queued runs waited");
    expect(s.querySelectorAll("[data-chart] [data-chart-bar]")).toHaveLength(3);
    expect(s.textContent).toContain("Every lane busy: 4.5 h");
    expect(s.textContent).toContain("Held for overlapping files: 1.5 h");
    expect(s.textContent).toContain("Factory paused: not recorded");
    expect(s.textContent).toContain("4 runs waited 6 h");
  });

  it("Failures: a table of error code, count and worker-hours", async () => {
    answer = full;
    const s = section(await show(), "Failures");
    expect([...s.querySelectorAll("th")].map((h) => h.textContent?.toLowerCase())).toEqual(["error code", "count", "worker-hours"]);
    const rows = [...s.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    // The code in words (the run's failure title), never a snake_case name (the responsive check's raw-name rule).
    expect(rows).toEqual([[en["failure.lease_expired.title"], "3", "1.5 h"], [en["failure.tests_failed.title"], "1", "0.5 h"]]);
    expect(s.textContent).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it("Lanes: each hour's text names its day, so the same clock hour on two days reads apart", async () => {
    answer = { ...full, capacity: { ...full.capacity, hours: [
      { start: "2026-11-19T10:00:00.000Z", available: 2, busy: 1, utilization: 0.5 },
      { start: "2026-11-20T10:00:00.000Z", available: 2, busy: 1, utilization: 0.5 },
    ] } };
    const items = [...section(await show(), "Lanes").querySelectorAll("li")].filter((l) => !l.closest("[data-chart]")).map((l) => l.textContent ?? "").filter((x) => x.includes("lane-hours busy"));
    expect(items).toHaveLength(2);
    expect(new Set(items).size).toBe(2);
  });

  it("Hotspot files: a table of path, runs, merged items and holds, most runs first; an unknown count reads no data", async () => {
    answer = full;
    const s = section(await show(), "Hotspot files");
    expect([...s.querySelectorAll("th")].map((h) => h.textContent?.toLowerCase())).toEqual(["path", "runs", "merged items", "holds"]);
    const rows = [...s.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    expect(rows).toEqual([["src/compose.ts", "7", "2", "1"], ["src/core/types.ts", "3", "no data", "0"]]);
    // A path is a raw name: marked so, as the responsive check's raw-name rule asks.
    expect(s.querySelector("tbody td [data-raw]")?.textContent).toBe("src/compose.ts");
  });

  it("each section shows an EmptyState when its read has no data", async () => {
    const card = await show();
    for (const title of TITLES) {
      const s = section(card, title);
      expect(s.querySelector("[data-chart]"), title).toBeNull();
      expect(s.querySelector("table"), title).toBeNull();
      expect(s.textContent!.length, title).toBeGreaterThan(title.length);
    }
    expect(section(card, "Where waiting went").textContent).toContain("No waiting is recorded in this period.");
    expect(section(card, "Lanes").textContent).toContain("No lane was busy in this period.");
    expect(section(card, "Why queued runs waited").textContent).toContain("No run waited in the queue in this period.");
    expect(section(card, "Failures").textContent).toContain("No attempt failed in this period.");
    expect(section(card, "Hotspot files").textContent).toContain("No file reached 3 runs in this period.");
  });

  it("uses only token classes: no hex colour in the view", () => {
    const src = readFileSync(join(process.cwd(), "web/src/views/efficiency.tsx"), "utf8");
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(/\b(?:bg|text|border)-\[/);
  });

  it("the new strings are efficiency.* keys whose English titles are the section titles", () => {
    const keys = ["efficiency.where", "efficiency.lanes", "efficiency.queued", "efficiency.failures", "efficiency.hotspots"] as const;
    expect(keys.map((k) => en[k])).toEqual(TITLES);
  });
});
