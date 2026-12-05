// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityView } from "../web/src/api/activity.js";
import type { SpendView } from "../web/src/api.js";
import { localDateTime, localShortDateTime, utcDayShort } from "../web/src/lib/format.js";
import { clock, visibleText } from "./ui-health-helpers.js";

// Health's Activity and Cost tabs write times for people (design-system/writing.md): short local forms, never ISO-shaped,
// and "UTC" only in the Cost help line. Pages are built with createElement: tsconfig.test.json checks this file without JSX.
const ACTIVITY_MODULE = "../web/src/views/activity/page.js";
const SPEND_MODULE = "../web/src/views/spend.js";
const { ActivityBody } = (await import(/* @vite-ignore */ ACTIVITY_MODULE)) as { ActivityBody: FunctionComponent<{ view: ActivityView; now: number }> };
const { SpendSection } = (await import(/* @vite-ignore */ SPEND_MODULE)) as { SpendSection: FunctionComponent };

const ISO_DAY = /\d{4}-\d{2}-\d{2}/;
const UTC = /\bUTC\b/;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const NOW = Date.parse("2026-12-01T20:00:00.000Z");
const local = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).toISOString();
const OLD = local(2026, 11, 30, 15, 30);
const TODAY = new Date(NOW).toISOString();

const ACTIVITY: ActivityView = {
  as_of: TODAY,
  retention_days: 30,
  actors: [{
    actor_id: "system:chat", name: "Chat check", about: "Checks chat.", state: "idle", now: "idle", last_at: OLD, next_run_at: null, transcript: null,
    actions: [
      { seq: 1, kind: "check", subject: "chat", outcome: "ok", reason: "fine", at: OLD, link: null },
      { seq: 2, kind: "check", subject: "chat", outcome: "ok", reason: "fine", at: TODAY, link: null },
    ],
  }],
  alerts: [{ alert_id: "al_test", text: "Chat check failed today.", created_at: OLD }],
};

const day = (d: string, cost_usd: number) => ({ day: d, cost_usd, tokens: 0, runs: 0, unknown: 0, top: [] });
const DAYS = Array.from({ length: 30 }, (_, i) => day(new Date(Date.UTC(2026, 9, 17 + i)).toISOString().slice(0, 10), 0));
DAYS[0] = day("2026-11-01", 1);
DAYS[29] = day("2026-11-30", 2);
const SPEND: SpendView = {
  as_of: TODAY, today: "2026-11-30", week_start: "2026-11-30", budgets: { daily_usd: null, weekly_usd: null }, from: "2026-11-01", to: "2026-11-30",
  total: { cost_usd: 3, tokens: 0, runs: 0, unknown: 0 }, chat: { cost_usd: 0, tokens: 0, turns: 0, unknown: 0 }, coordinator: { cost_usd: 0, tokens: 0, turns: 0, unknown: 0 },
  days: DAYS, items: [], items_total: 0, limit: 20, offset: 0, next_offset: null,
};

const realTz = process.env.TZ;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/v1/spend") return json(SPEND);
    if (url === "/api/v1/session") return json({ as_of: "x", csrf_token: "tok", commands_enabled: false, actor: null, actor_source: null });
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (realTz === undefined) delete process.env.TZ;
  else process.env.TZ = realTz;
});

function show(page: FunctionComponent<never>, props?: object) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, createElement(page as FunctionComponent, props)));
}

describe("Health > Activity: short local times", () => {
  it("the alarm When cell and each recent-actions At cell read a short form, the full time in title", () => {
    const { container } = show(ActivityBody as FunctionComponent<never>, { view: ACTIVITY, now: NOW });
    const short = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(OLD));
    for (const cell of [...container.querySelectorAll("td span[title]")].filter((s) => s.textContent === short)) expect(cell.getAttribute("title")).toBe(localDateTime(OLD));
    expect(container.querySelectorAll(`span[title="${localDateTime(OLD)}"]`).length).toBeGreaterThanOrEqual(3);
    expect(screen.getAllByText(short).length).toBe(2); // the alarm and the older action
    expect(screen.getAllByText(clock(TODAY)).some((n) => n.getAttribute("title") === localDateTime(TODAY))).toBe(true); // today: the time alone
  });

  it("shows no ISO-shaped date and no UTC outside a Details disclosure", () => {
    const { container } = show(ActivityBody as FunctionComponent<never>, { view: ACTIVITY, now: NOW });
    const text = visibleText(container);
    expect(text).not.toMatch(ISO_DAY);
    expect(text).not.toMatch(UTC);
  });
});

describe("Health > Cost: short dates", () => {
  it("the chart is titled and labelled without UTC; the axis and bar labels are short dates", async () => {
    const { container } = show(SpendSection);
    await screen.findByRole("list", { name: "Cost per day, last 30 days" });
    expect(screen.getByText("Cost per day")).toBeTruthy();
    expect([...container.querySelectorAll('[data-axis="x"] span')].map((s) => s.textContent)).toEqual(["Nov 1", "Nov 30"]);
  });

  it("the only ISO-shaped day or UTC left in the visible text is the help line's", async () => {
    const { container } = show(SpendSection);
    await screen.findByRole("list", { name: "Cost per day, last 30 days" });
    const help = "What the agent runs cost, by day (UTC).";
    expect(screen.getByText(help)).toBeTruthy();
    const text = visibleText(container).replace(help, "");
    expect(text).not.toMatch(ISO_DAY);
    expect(text).not.toMatch(UTC);
  });

  it("a UTC day shows as the same short date in every time zone", () => {
    for (const tz of ["Pacific/Honolulu", "America/Los_Angeles", "UTC", "Asia/Seoul", "Pacific/Kiritimati"]) {
      process.env.TZ = tz;
      expect(utcDayShort("2026-11-01")).toBe("Nov 1");
      expect(utcDayShort("2026-11-30")).toBe("Nov 30");
    }
    expect(utcDayShort("soon")).toBe("soon");
  });
});

describe("localShortDateTime", () => {
  it("omits the date for today only, and leaves a non-time as it is", () => {
    expect(localShortDateTime(TODAY, NOW)).toBe(clock(TODAY));
    expect(localShortDateTime(OLD, NOW)).toMatch(/^Nov 30, /);
    expect(localShortDateTime("never", NOW)).toBe("never");
  });
});
