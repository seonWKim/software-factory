// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EfficiencyFigure, EfficiencyPeriod, EfficiencyTierMerges, EfficiencyView } from "../web/src/api/efficiency.js";

// Health's Efficiency tab (design 06-efficiency): one Card with the finished-item charts and their totals, the chosen
// period's figures (7 days by default; a quick choice, a Custom duration or a week's bar) with the change from the
// period of the same length before ("−18% vs previous 7 days"), "no data" for a period with none, the medians' trend,
// every chart value in a tooltip on hover and focus, the left-out and not-counted numbers, the period's slowest and
// costliest items linking to their pages, and the per-tier merge record with the rule's result.

const PAGE_MODULE = "../web/src/views/pages.js";
const EFFICIENCY_MODULE = "../web/src/views/efficiency.js";
const { EfficiencyTab, customRange } = (await import(/* @vite-ignore */ EFFICIENCY_MODULE)) as { EfficiencyTab: FunctionComponent; customRange(amount: string, unit: "h" | "d"): string | null };
const { HealthPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { HealthPage: FunctionComponent };

const SLOW = { timeout: 5_000 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const HOUR = 3_600_000;

const fig = (over: Partial<EfficiencyFigure> = {}): EfficiencyFigure => ({ median: null, p90: null, median_change: null, p90_change: null, not_counted: 0, ...over });
const owner = { merged: 0, asks: 0, touches_per_merged: null, wait_hours_median: null, revert_rate: null, reverted_or_fixed: 0 };
const period = (over: Partial<EfficiencyPeriod> = {}): EfficiencyPeriod => ({
  finished: 0, finished_change: null, tokens: fig(), total: fig(), agent: fig(), waiting: fig(), owner, slowest: [], costliest: [], trend: { step: "day", points: [] }, ...over,
});
const trendPoint = (start: string, tokens: number | null) => ({ start, finished: tokens === null ? 0 : 1, tokens, total: tokens === null ? null : 3 * HOUR, agent: null, waiting: null });
const item = (id: string, title: string, total_ms: number, cost_usd: number) => ({
  work_item_id: id, title, merged_at: "2026-11-19T00:00:00.000Z", total_ms, agent_ms: HOUR, waiting_ms: total_ms - HOUR, tokens: 1000, cost_usd, runs_without_usage: 0,
});
const bars = (n: number, step: number, counts: Record<number, number> = {}) => Array.from({ length: n }, (_, i) => ({ start: new Date(Date.parse("2026-09-28T00:00:00.000Z") + i * step).toISOString(), count: counts[i] ?? 0 }));

const tierRow = (tier: number | null, over: Partial<EfficiencyTierMerges> = {}): EfficiencyTierMerges => ({
  tier, merged: 0, reverted_or_fixed: 0, not_accept: 0, sample: 0, sample_bad: 0, sample_critical: 0, rule: "too_few", qualifies: false, ...over,
});
const tierRows: EfficiencyTierMerges[] = [
  tierRow(1, { merged: 12, reverted_or_fixed: 1, not_accept: 2, sample: 50, sample_bad: 1, rule: "met", qualifies: true }),
  tierRow(2, { merged: 7, reverted_or_fixed: 2, sample: 50, sample_bad: 2, sample_critical: 1, rule: "not_met" }),
  tierRow(3, { merged: 3, sample: 30 }),
  tierRow(4, { rule: "never" }),
  tierRow(5, { rule: "never" }),
  tierRow(null),
];
let merges: EfficiencyTierMerges[] = tierRows;

const weeks = bars(8, 7 * 24 * HOUR, { 6: 2, 7: 1 });
const view: EfficiencyView = {
  as_of: "2026-11-20T12:30:00.000Z",
  hours: { bars: bars(24, HOUR, { 23: 1 }), total: 1 },
  days: { bars: bars(14, 24 * HOUR, { 13: 1 }), total: 1 },
  weeks: { bars: weeks, total: 3 },
  range: { from: "2026-11-13T12:30:00.000Z", to: "2026-11-20T12:30:00.000Z", previous_from: "2026-11-06T12:30:00.000Z" },
  period: period({
    finished: 1, finished_change: -50,
    tokens: fig({ median: 820, p90: 820, median_change: -18, p90_change: 5, not_counted: 2 }),
    total: fig({ median: 8 * HOUR, p90: 8 * HOUR, median_change: -18 }),
    agent: fig({ median: 2 * HOUR, p90: 2 * HOUR, not_counted: 1 }),
    waiting: fig({ median: 6 * HOUR, p90: 6 * HOUR }),
    slowest: [item("wi_new", "Newest task", 8 * HOUR, 3)],
    costliest: [item("wi_new", "Newest task", 8 * HOUR, 3)],
    trend: { step: "day", points: [trendPoint("2026-11-18T12:30:00.000Z", null), trendPoint("2026-11-19T12:30:00.000Z", 1_800_000)] },
  }),
  left_out: { total: 3, cancelled: 1, rejected: 1, failed: 1 },
  runs_without_usage: 2,
  merges: tierRows,
  flow: { waits: { open: { hours: 0, causes: {} } } },
  capacity: { available_lane_hours: "not recorded", busy_lane_hours: 0, utilization: "not recorded", hours: [], busy_by_kind: {} },
  run_waits: { runs: 0, hours: 0, causes: {} },
  failures: { by_code: [] },
  hotspots: { threshold: 3, files: [] },
};

/** The efficiency reads asked for, as their query strings. */
let reads: string[];

/** The answer for one efficiency query: a week's (from/to) is the week of Nov 9 with an older task; a range is its length. */
function answer(query: URLSearchParams): EfficiencyView {
  const from = query.get("from");
  if (from === weeks[0]!.start) return { ...view, range: { from, to: "2026-10-05T00:00:00.000Z", previous_from: "2026-09-21T00:00:00.000Z" }, period: period() };
  if (from) {
    return { ...view, range: { from, to: new Date(Date.parse(from) + 7 * 24 * HOUR).toISOString(), previous_from: "2026-11-02T00:00:00.000Z" },
      period: period({ finished: 2, tokens: fig({ median: 1000, p90: 1000 }), slowest: [item("wi_old", "Older task", 10 * HOUR, 1)], costliest: [item("wi_old", "Older task", 10 * HOUR, 1)] }) };
  }
  const r = query.get("range")!;
  const ms = Number(r.slice(0, -1)) * (r.endsWith("h") ? HOUR : 24 * HOUR);
  const to = Date.parse(view.as_of);
  return { ...view, range: { from: new Date(to - ms).toISOString(), to: view.as_of, previous_from: new Date(to - 2 * ms).toISOString() } };
}

beforeEach(() => {
  reads = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/v1/efficiency?")) {
      const query = url.slice("/api/v1/efficiency?".length);
      reads.push(query);
      return json(200, { ...answer(new URLSearchParams(query)), merges });
    }
    if (url === "/api/v1/health") return json(200, { checked_at: view.as_of, checks: [] });
    if (url === "/api/v1/unreviewed-merges") return json(200, { merges: [] });
    if (url === "/api/v1/pauses") return json(200, { pauses: [], csrf_token: null });
    if (url.startsWith("/api/v1/overview")) return json(200, { as_of: view.as_of, stages: {}, needs_you: 0, open: 0, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 } });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  merges = tierRows;
  cleanup();
  vi.unstubAllGlobals();
});

async function show() {
  history.replaceState(null, "", "/app/health?tab=efficiency");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(HealthPage)));
  const card = await screen.findByRole("region", { name: "Efficiency" }, SLOW);
  await within(card).findByText("Finished items", undefined, SLOW);
  return card;
}

describe("Health page: Efficiency tab", () => {
  it("?tab=efficiency opens the Cost tab at it and shows the charts' totals and the last 7 days' figures with their change", async () => {
    const card = await show();
    expect(screen.getByRole("tab", { name: "Cost" }).getAttribute("aria-selected")).toBe("true");
    expect(reads).toEqual(["range=7d"]);
    expect(card.querySelectorAll("[data-chart]")).toHaveLength(3 + 4); // the finished charts, and one trend per figure
    expect(card.textContent).toContain("3 finished");
    expect(card.textContent).toContain("Last 7 days");
    expect(card.querySelector("[data-finished]")!.textContent).toBe("1 finished−50% vs previous 7 days");
    expect(card.textContent).toContain("−18% vs previous 7 days");
    expect(card.textContent).toContain("+5% vs previous 7 days");
    expect(card.textContent).toContain("2 items not counted for tokens");
    expect(card.textContent).toContain("1 items not counted for time");
    expect(card.querySelector("[data-left-out]")!.textContent).toContain("3 items closed without finishing: 1 cancelled, 1 rejected, 1 failed");
    expect(card.textContent).toContain("2 runs have no stored token count");
    expect(within(card).getAllByRole("link", { name: "Newest task" })[0]!.getAttribute("href")).toContain("wi_new");
    // No item IDs in the visible text.
    expect(card.textContent).not.toContain("wi_");
  });

  it("a click on a week's bar reads that week by from and to; a week with no figures shows no data, never 0; again goes back to 7 days", async () => {
    const card = await show();
    const weekly = within(card).getByRole("list", { name: "Last 8 weeks" });
    const buttons = within(weekly).getAllByRole("button");
    fireEvent.click(buttons[6]!);
    expect(await within(card).findByRole("heading", { name: "Week of Nov 9" }, SLOW)).toBeTruthy();
    expect(buttons[6]!.getAttribute("aria-pressed")).toBe("true");
    expect(reads).toContain(`from=${encodeURIComponent(weeks[6]!.start)}&to=${encodeURIComponent(weeks[7]!.start)}`);
    expect((await within(card).findAllByRole("link", { name: "Older task" }, SLOW)).length).toBeGreaterThan(0);
    // No quick choice is checked while a week is picked.
    expect(within(card).getByRole("radiogroup", { name: "Period" }).querySelector('[aria-checked="true"]')).toBeNull();
    fireEvent.click(buttons[0]!);
    expect(await within(card).findByRole("heading", { name: "Week of Sep 28" }, SLOW)).toBeTruthy();
    expect((await within(card).findAllByText("No item finished in this period.", undefined, SLOW)).length).toBeGreaterThan(0);
    expect(card.textContent).toContain("no data");
    expect(card.textContent).toContain("No item finished in this period.");
    fireEvent.click(buttons[0]!);
    expect(await within(card).findByRole("heading", { name: "Last 7 days" }, SLOW)).toBeTruthy();
    expect(location.search).toBe("?tab=efficiency");
  });

  it("a quick choice reads that period and labels the change against the previous period of the same length", async () => {
    const card = await show();
    const group = within(card).getByRole("radiogroup", { name: "Period" });
    expect(within(group).getAllByRole("radio").map((r) => r.textContent)).toEqual(["24h", "7d", "30d", "90d", "Custom"]);
    expect(within(group).getByRole("radio", { name: "7d" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(group).getByRole("radio", { name: "30d" }));
    expect(await within(card).findByRole("heading", { name: "Last 30 days" }, SLOW)).toBeTruthy();
    expect(reads.at(-1)).toBe("range=30d");
    expect(card.querySelector("[data-finished]")!.textContent).toBe("1 finished−50% vs previous 30 days");
    fireEvent.click(within(group).getByRole("radio", { name: "24h" }));
    expect(await within(card).findByRole("heading", { name: "Last 24 hours" }, SLOW)).toBeTruthy();
    expect(reads.at(-1)).toBe("range=24h");
  });

  it("Custom takes a whole number of days or hours: a valid one is read, an invalid one says so and reads nothing new", async () => {
    const card = await show();
    fireEvent.click(within(card).getByRole("radio", { name: "Custom" }));
    expect(await within(card).findByRole("heading", { name: "Last 14 days" }, SLOW)).toBeTruthy();
    expect(reads.at(-1)).toBe("range=14d");
    const amount = within(card).getByLabelText("Last");
    fireEvent.change(amount, { target: { value: "45" } });
    expect(await within(card).findByRole("heading", { name: "Last 45 days" }, SLOW)).toBeTruthy();
    expect(reads.at(-1)).toBe("range=45d");
    fireEvent.change(amount, { target: { value: "400" } });
    expect(within(card).getByRole("alert").textContent).toContain("up to 365 days");
    expect(reads).not.toContain("range=400d");
    expect(within(card).getByRole("heading", { name: "Last 45 days" })).toBeTruthy();
    // The rule itself, hours included: 1 hour up to 365 days, whole numbers only.
    expect(customRange("36", "h")).toBe("36h");
    expect(customRange("8760", "h")).toBe("8760h");
    expect(customRange("8761", "h")).toBeNull();
    expect(customRange("0", "d")).toBeNull();
    expect(customRange("1.5", "d")).toBeNull();
  });

  it("hovering or focusing a chart bar shows its period and value in a tooltip, formatted as the table", async () => {
    const card = await show();
    const hourly = within(card).getByRole("list", { name: "Last 24 hours" });
    const lastHour = hourly.querySelectorAll<HTMLElement>("[data-chart-bar]")[23]!;
    fireEvent.mouseEnter(lastHour);
    expect(screen.getByRole("tooltip").textContent).toMatch(/^\d{1,2}\s?(AM|PM): 1 finished$/i);
    fireEvent.mouseLeave(lastHour);
    expect(screen.queryByRole("tooltip")).toBeNull();
    // A trend bar is a tab stop: focus shows its day, the median formatted as the table (1.8M tokens) and the count.
    const tokens = card.querySelector<HTMLElement>('[data-trend="efficiency.tokens"]')!;
    const bar = tokens.querySelectorAll<HTMLElement>("[data-chart-bar]")[1]!;
    expect(bar.tabIndex).toBe(0);
    fireEvent.focus(bar);
    expect(screen.getByRole("tooltip").textContent).toBe("Nov 19: 1.8M (1 finished)");
    fireEvent.blur(bar);
    fireEvent.focus(tokens.querySelectorAll<HTMLElement>("[data-chart-bar]")[0]!);
    expect(screen.getByRole("tooltip").textContent).toBe("Nov 18: no data (0 finished)");
    const total = card.querySelector<HTMLElement>('[data-trend="efficiency.totalTime"]')!;
    fireEvent.mouseEnter(total.querySelectorAll<HTMLElement>("[data-chart-bar]")[1]!);
    expect(screen.getAllByRole("tooltip").at(-1)!.textContent).toBe("Nov 19: 3h (1 finished)");
  });

  it("shows the per-tier merge record and whether each tier meets the rule, in a table under Merges by risk level", async () => {
    const card = await show();
    const table = await within(card).findByRole("table", { name: "Merges by risk level" }, SLOW);
    const rows = within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell").map((c) => c.textContent));
    expect(rows).toEqual([
      ["Risk level 1", "12", "1", "2", "Met"],
      ["Risk level 2", "7", "2", "0", "Not met: 2 reverted or fixed forward, 1 critical"],
      ["Risk level 3", "3", "0", "0", "Too few merges: 30 of 50"],
      ["Risk level 4", "0", "0", "0", "Never"],
      ["Risk level 5", "0", "0", "0", "Never"],
      ["No risk level", "0", "0", "0", "Too few merges: 0 of 50"],
    ]);
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Risk level", "Merges, 30 days", "Reverted or fixed forward", "Your verdicts other than accept", "Rule"]);
  });

  it("with no merge recorded, Merges by risk level shows an empty state instead of the table", async () => {
    merges = tierRows.map((r) => tierRow(r.tier, { rule: r.rule === "never" ? "never" : "too_few" }));
    const card = await show();
    expect(await within(card).findByText("No merge is recorded yet.", undefined, SLOW)).toBeTruthy();
    expect(within(card).queryByRole("table", { name: "Merges by risk level" })).toBeNull();
  });

  it("EfficiencyTab shows short local or UTC-day times: no ISO date, no UTC; the hour axis ends carry the full local time", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(createElement(QueryClientProvider, { client }, createElement(EfficiencyTab)));
    await screen.findByText("Finished items", undefined, SLOW);
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).not.toMatch(/\bUTC\b/);
    const hourly = container.querySelector('[data-chart="Last 24 hours"]')!;
    const ends = [...hourly.querySelectorAll("[aria-hidden] > span[title]")];
    expect(ends).toHaveLength(2);
    for (const e of ends) {
      expect(e.textContent).toMatch(/^\d{1,2}\s?(AM|PM)$/i);
      expect(e.getAttribute("title")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    }
    const daily = container.querySelector('[data-chart="Last 14 days"]')!;
    expect(daily.textContent).toContain("Sep 28");
    expect(daily.textContent).toMatch(/Sep 28: 0 finished/);
    expect(hourly.textContent).toMatch(/\d{1,2}\s?(AM|PM): 0 finished/i);
  });

  it("each chart bar <li> is a positioned box, so its sr-only label stays inside the chart (issue #960)", async () => {
    const card = await show();
    const charts = [...card.querySelectorAll("[data-chart]")];
    expect(charts.length).toBeGreaterThan(0);
    for (const chart of charts) {
      const bars = [...chart.querySelectorAll("ol > li")];
      expect(bars.length).toBeGreaterThan(0);
      for (const li of bars) {
        expect(li.classList.contains("relative")).toBe(true);
        expect(li.querySelector(".sr-only")).not.toBeNull();
      }
    }
  });
});
