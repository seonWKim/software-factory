// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Overview } from "../web/src/api.js";
import { localShortDate } from "../web/src/lib/format.js";
import { SLOW, health, json, overview, show, useHealthFetch, visibleText } from "./helpers/classifier.js";

// The failed chat check's Needs-you row (issues #915, #930), which points to this page's Chat check card: its plain
// sentence naming what to do, wrapped and never cut, "See the chat check" and Dismiss in the row's action slot (below
// the sentence at 390 px), and the raw error only under its closed Details.
const CHAT_SENTENCE = "Alarm: the daily chat check failed, so chat answers may be wrong";
const CHAT_RAW = "Chat check failed today: the run stopped with an error: no answer from CHAT_MODEL (docs/setup.md §3, run: npm run setup).";
const CODE_NAMES = /[A-Z][A-Z0-9_]{3,}|docs\/|npm run|§/;
const chatAlarm = (over: Record<string, unknown> = {}) => ({
  code: "alarm", text: CHAT_SENTENCE, command: "See the chat check on the Health page (/app/health?tab=chatcheck)", until: null, alert_id: "al_1",
  pattern: "chat_eval_failed", error_code: "run_error", detail: CHAT_RAW, ...over,
});

useHealthFetch();

describe("Needs you: the failed chat check's row links the Chat check card", () => {
  const BANNER_MODULE = "../web/src/views/system-banner.js";

  it("shows the sentence in full, See the chat check and Dismiss in the action slot, and the raw error only inside Details", async () => {
    const { CheckRow } = (await import(/* @vite-ignore */ BANNER_MODULE)) as { CheckRow: FunctionComponent<{ action: unknown }> };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/v1/pauses" ? 200 : 404, url === "/api/v1/pauses" ? { pauses: [], csrf_token: "t" } : {})));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement("ul", null, createElement(CheckRow, { action: chatAlarm() }))));
    const row = document.querySelector<HTMLElement>('li[data-check="alarm"]')!;
    const summary = row.querySelector<HTMLElement>("[data-alarm-summary]")!;
    expect(summary.textContent).toBe(CHAT_SENTENCE);
    expect(summary.textContent).toMatch(/so chat answers may be wrong$/);
    expect(summary.className.split(" ")).not.toContain("truncate");
    const slot = row.querySelector<HTMLElement>("[data-row-action]")!;
    expect(within(slot).getByRole("link", { name: "See the chat check" }).getAttribute("href")).toBe("/app/health?tab=chatcheck");
    expect(await within(slot).findByRole("button", { name: "Dismiss" })).toBeTruthy();
    // The action slot takes its own full-width line below `sm`, like the other rows with a visible action.
    expect(slot.className.split(" ")).toContain("max-sm:basis-full");
    expect(row.querySelector("[data-row-menu]")).toBeNull();
    const details = row.querySelector<HTMLElement>("[data-alarm-details]")!;
    const closed = row.cloneNode(true) as HTMLElement;
    closed.querySelector("[data-alarm-details]")!.remove();
    expect(closed.textContent).not.toMatch(CODE_NAMES);
    fireEvent.click(within(details).getByText("Details"));
    expect(await within(details).findByText(CHAT_RAW)).toBeTruthy();
    expect(row.textContent!.split(CHAT_RAW)).toHaveLength(2); // printed once, under Details
    expect(summary.textContent).not.toContain(CHAT_RAW);
  });
});

describe("Health page: the Chat check card (issue #930)", () => {
  const BELOW_RAW = "Chat check failed today: 5 of 12 answered (needs 8). Most failures: the model did not finish (6). First provider detail: HTTP 529.";

  it("?tab=chatcheck opens Overview with the Chat check card above Checks: the day, passed of total, the bar, what to do, the raw text under Details", async () => {
    health.current = overview({ system_actions: [chatAlarm({ error_code: "below_bar", detail: BELOW_RAW, chat_check: { day: "2026-11-29", passed: 5, total: 12, bar: 8, top_failure: { reason: "the model did not finish", count: 6 } } })] as NonNullable<Overview["system_actions"]> });
    const list = await show("chatcheck");
    expect(within(list).getByRole("tab", { name: /^Overview/ }).getAttribute("aria-selected")).toBe("true");
    const card = await screen.findByRole("region", { name: "Chat check" }, SLOW);
    const order = [...document.querySelectorAll("[data-health-section]")].map((e) => e.getAttribute("data-health-section"));
    expect(order.indexOf("chatcheck")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("chatcheck")).toBeLessThan(order.indexOf("checks"));
    const text = visibleText(card);
    expect(text).toContain("daily chat check");
    expect(text).toContain(localShortDate("2026-11-29T12:00:00.000Z"));
    expect(text).toContain("5 of 12 questions answered, 8 needed");
    expect(text).toContain("Most common failure: the model did not finish (6).");
    expect(text).toContain("The next daily run checks again");
    expect(text).not.toContain("HTTP 529");
    fireEvent.click(within(card).getByText("Details"));
    expect(await within(card).findByText(BELOW_RAW)).toBeTruthy();
  });

  it("a run that threw says it stopped with an error, with the error under Details only", async () => {
    health.current = overview({ system_actions: [chatAlarm()] as NonNullable<Overview["system_actions"]> });
    await show();
    const card = await screen.findByRole("region", { name: "Chat check" }, SLOW);
    expect(visibleText(card)).toContain("The daily chat check stopped with an error");
    expect(visibleText(card)).not.toMatch(CODE_NAMES);
    fireEvent.click(within(card).getByText("Details"));
    expect(await within(card).findByText(CHAT_RAW)).toBeTruthy();
  });

  it("with no chat check alarm open there is no Chat check card", async () => {
    await show();
    await screen.findByRole("region", { name: "Checks" }, SLOW);
    expect(document.querySelector("[data-health-section=chatcheck]")).toBeNull();
    expect(screen.queryByRole("region", { name: "Chat check" })).toBeNull();
  });
});
