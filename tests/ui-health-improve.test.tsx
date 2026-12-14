// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { ImproveView } from "../web/src/api.js";
import { localShortDate } from "../web/src/lib/format.js";
import { FILE_PATH, ISO, SLOW, json, show, useHealthFetch } from "./ui-health-helpers.js";

// The improve report is the Health page's Improve tab (design 09-dashboard-system, 2026-11-21; it left the Rules page),
// read from GET /api/v1/rules's `improve`; with no such read there is no tab. Each failure group is titled in plain words (a
// title per group: its detail, else its draft cause, else "Repeated failure"); its code, detail and draft sit behind a Disclosure.
describe("Health page: Improve tab", () => {
  const IMPROVE_TOKEN = "tok_improve";
  // Two days, so the window is never one whole local day in any time zone and the header always reads as a range
  // (a one-day UTC window read "Yesterday" under TZ=UTC on CI). The Yesterday case has its own test below.
  const report: ImproveView["report"] = {
    window_start: "2026-11-14T00:00:00.000Z", window_end: "2026-11-16T00:00:00.000Z", created_at: "2026-11-16T00:05:00.000Z", runs: 4, patterns: 1,
    groups: [
      { error_code: "checks_failed", detail: "npm test exited #", runs: 2, hotspot: false, draft: { cause: "a flaky port", fix: "pin the port", note: null }, filing: { status: "filed", reason: null, ref: "local:local-1", runs: null } },
      { error_code: "hotspot", detail: "web/src/i18n/en.ts", runs: 3, hotspot: true, draft: null, filing: { status: "skipped", reason: "recently_closed", ref: null, runs: null } },
      { error_code: "weird_new_code", detail: null, runs: 2, hotspot: false, draft: { cause: null, fix: null, note: { status: "withheld", reason: "withheld" } }, filing: null },
      { error_code: "other_code", detail: null, runs: 2, hotspot: false, draft: { cause: "a stale cache", fix: null, note: null }, filing: { status: "failed", reason: "brand_new_reason", ref: null, runs: null } },
    ],
  };
  const improve = (over: Partial<ImproveView> = {}): ImproveView => ({ report, run_now: true, csrf_token: IMPROVE_TOKEN, ...over });
  let rulesBody: unknown;
  let answer: { status: number; body: unknown };
  let posts: { url: string; init: RequestInit }[];
  let rulesReads: number;

  useHealthFetch((url, init) => {
    if (init?.method === "POST") {
      posts.push({ url, init });
      return json(answer.status, answer.body);
    }
    if (url === "/api/v1/rules") {
      rulesReads++;
      return rulesBody === null ? json(404, { error: "Not found." }) : json(200, rulesBody);
    }
    return undefined;
  });
  beforeEach(() => {
    rulesBody = { enabled: true, entries: [], applied: null, retired: null, error: null, csrf_token: null, judge: null, home: null, turn_on: null, improve: improve() };
    answer = { status: 200, body: { run_id: "run_queued_1" } };
    posts = [];
    rulesReads = 0;
  });

  const section = () => screen.findByRole("region", { name: "Improve report" }, SLOW);

  it("the improve report is the Review tab's last section; with no rules read it is not drawn", async () => {
    const list = await show();
    fireEvent.click(within(list).getByRole("tab", { name: "Review" }));
    await section();
    expect([...document.querySelectorAll("[data-health-section]")].map((e) => e.getAttribute("data-health-section"))).toEqual(["merges", "improve"]);
    cleanup();
    rulesBody = null;
    const again = await show("improve");
    expect(within(again).getByRole("tab", { name: "Review" }).getAttribute("aria-selected")).toBe("true");
    await screen.findByRole("region", { name: "Merged without review" }, SLOW);
    await waitFor(() => expect(rulesReads).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Improve report" })).toBeNull();
  });

  const REASONS: Record<string, string> = {
    issue_cap: "the daily limit of new issues was reached", comment_cap: "the daily limit of comments was reached", recently_closed: "a similar issue closed recently",
    no_source: "no issue tracker to file to", needs_person: "it needs a person to decide", host_sleep: "the computer was asleep", pause: "the factory was paused",
    in_flight: "it is being filed now", open_item: "an open item already covers it", call_cap: "the limit of model calls was reached", error: "an error stopped it",
    refused: "the model refused", max_tokens: "the model's answer was cut off", invalid_output: "the model's answer could not be read", withheld: "held back for a possible secret",
  };

  it("shows the header, one row per group titled in plain words; the code, detail and draft are behind a Disclosure", async () => {
    await show("improve");
    const s = await section();
    const windowText = s.querySelector("[data-improve-window]")!.textContent!;
    expect(windowText).toBe(`${localShortDate(report!.window_start)} to ${localShortDate(report!.window_end)}: 4 repeating problems across 4 runs`);
    expect(windowText).not.toMatch(ISO);
    expect(windowText).not.toContain("single-run");
    const rows = [...s.querySelectorAll<HTMLElement>("[data-improve-group]")];
    expect(rows.map((r) => r.querySelector("[data-group-title]")!.textContent)).toEqual(["npm test exited #", "Often-edited file", "Repeated failure", "a stale cache"]);
    for (const r of rows) {
      expect(r.matches("[data-list-row]")).toBe(true);
      expect(r.querySelector("[data-group-title]")!.textContent).not.toMatch(FILE_PATH);
    }
    expect(rows[0]!.querySelector("[data-details]")!.textContent).toContain("2 runs");
    expect(rows[0]!.querySelector("[data-filing]")!.textContent).toBe("Filed as local:local-1");
    expect(rows[1]!.querySelector("[data-filing]")!.textContent).toBe("Not filed: a similar issue closed recently. Nothing for you to do.");
    expect(rows[2]!.querySelector("[data-filing]")!.textContent).toBe("Not filed yet");
    // An unmapped reason reads "Not filed" with no code and no parentheses.
    expect(rows[3]!.querySelector("[data-filing]")!.textContent).toBe("Not filed");
    // The draft opens under "Draft and details", lazily.
    const toggle = within(rows[0]!).getByText("Draft and details").closest("summary")!;
    expect(rows[0]!.querySelector("[data-draft]")).toBeNull();
    fireEvent.click(toggle);
    expect((await waitFor(() => rows[0]!.querySelector("[data-draft]")!)).textContent).toContain("a flaky port");
    expect(rows[0]!.querySelector("[data-draft]")!.textContent).toContain("pin the port");
    expect(rows[0]!.querySelector("code")!.textContent).toBe("checks_failed");
    expect(within(rows[0]!).getByText("Technical detail").closest("[data-draft]")).toBeNull();
    expect(within(rows[0]!).queryByText("Code")).toBeNull();
    expect(s.querySelector("[data-improve-window]")!.nextElementSibling!.textContent).toBe("The factory files a task for each problem it can fix.");
    fireEvent.click(within(rows[2]!).getByText("Draft and details").closest("summary")!);
    expect((await waitFor(() => rows[2]!.querySelector("[data-draft]")!)).textContent).toBe("No draft (held back for a possible secret)");
  });

  it("a linked group reads Already tracked in {ref}", async () => {
    const g = { error_code: "l1", detail: "d", runs: 2, hotspot: false, draft: null, filing: { status: "linked" as const, reason: null, ref: "local:local-9", runs: null } };
    rulesBody = { ...(rulesBody as object), improve: improve({ report: { ...report!, groups: [g] } }) };
    await show("improve");
    const s = await section();
    expect(s.querySelector("[data-filing]")!.textContent).toBe("Already tracked in local:local-9");
  });

  it("a previous-local-day window reads Yesterday (date) with the group and run counts", async () => {
    const day = new Date(2026, 10, 18);
    const next = new Date(2026, 10, 19);
    const made = new Date(2026, 10, 19, 0, 5);
    const group = { error_code: "x_y", detail: "d", runs: 1, hotspot: false, draft: null, filing: null };
    rulesBody = { ...(rulesBody as object), improve: improve({ report: { ...report!, window_start: day.toISOString(), window_end: next.toISOString(), created_at: made.toISOString(), runs: 12, groups: Array.from({ length: 15 }, () => group) } }) };
    await show("improve");
    const s = await section();
    expect(s.querySelector("[data-improve-window]")!.textContent).toBe("Yesterday (Nov 18): 15 repeating problems across 12 runs");
  });

  const CLEARED = new Set(["issue_cap", "comment_cap", "recently_closed", "in_flight", "open_item", "call_cap", "host_sleep"]);
  it.each(Object.entries(REASONS))("the filing reason %s reads as a plain phrase, and a draft note too", async (code, phrase) => {
    const g = (i: number) => ({ error_code: `c${i}`, detail: `g${i}`, runs: 2, hotspot: false, draft: { cause: null, fix: null, note: { status: "skipped", reason: code } }, filing: { status: "skipped" as const, reason: code, ref: null, runs: null } });
    rulesBody = { ...(rulesBody as object), improve: improve({ report: { ...report!, groups: [g(1)] } }) };
    await show("improve");
    const s = await section();
    const row = s.querySelector<HTMLElement>("[data-improve-group]")!;
    expect(row.querySelector("[data-filing]")!.textContent).toBe(CLEARED.has(code) ? `Not filed: ${phrase}. Nothing for you to do.` : `Not filed: ${phrase}.`);
    fireEvent.click(within(row).getByText("Draft and details").closest("summary")!);
    expect((await waitFor(() => row.querySelector("[data-draft]")!)).textContent).toBe(`No draft (${phrase})`);
  });

  it("with no report it says so; with no run_now there is no Run now button", async () => {
    rulesBody = { ...(rulesBody as object), improve: improve({ report: null, run_now: false, csrf_token: null }) };
    await show("improve");
    const s = await section();
    expect(s.textContent).toContain("no improve run has reported yet");
    expect(within(s).queryByRole("button", { name: "Check the last 24 hours now" })).toBeNull();
  });

  it("Run now posts to POST /api/v1/improve/run with the x-csrf-token header; a 200 shows a notice with no run id", async () => {
    await show("improve");
    const s = await section();
    expect(s.textContent).not.toContain("queues an improve run of the last 24 hours");
    fireEvent.click(within(s).getByRole("button", { name: "Check the last 24 hours now" }));
    expect((await within(s).findByRole("status")).textContent).toBe("Check started. The result appears here in a few minutes.");
    expect(s.querySelector("[data-run-now]")!.textContent).not.toContain("run_");
    expect(posts.map((p) => p.url)).toEqual(["/api/v1/improve/run"]);
    expect(new Headers(posts[0]!.init.headers).get("x-csrf-token")).toBe(IMPROVE_TOKEN);
    expect(JSON.parse(String(posts[0]!.init.body))).toEqual({});
  });

  it("a 409 shows its error and run_id, and the rules are not reloaded into a success", async () => {
    answer = { status: 409, body: { error: "An improve run is already queued (run_busy).", run_id: "run_busy" } };
    await show("improve");
    const s = await section();
    const before = rulesReads;
    fireEvent.click(within(s).getByRole("button", { name: "Check the last 24 hours now" }));
    const alert = await within(s).findByRole("alert");
    expect(alert.textContent).toContain("An improve run is already queued (run_busy).");
    expect(within(s).queryByRole("status")).toBeNull();
    expect(rulesReads).toBe(before);
  });
});
