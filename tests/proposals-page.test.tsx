// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProposalRow, ProposalsView } from "../web/src/api.js";
import { proposals } from "../web/src/i18n/en/proposals.js";
import { PAGES, routeFor } from "../web/src/pages.js";

// tsconfig.test.json checks this file without JSX, so the page is built with createElement and its .tsx module is
// loaded by a specifier the node check skips (as tests/ui-rules-page.test.tsx does).
const PAGE_MODULE = "../web/src/views/proposals.js";
const { ProposalsPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ProposalsPage: FunctionComponent };

// The Proposals page (design 09-dashboard-proposals, issue #496): each proposal with one verdict line over its golden
// evidence (catch and false-alarm rates before and after); its file, case count and change behind "Details"; a waiting one shows
// Promote and has Promote, Hold and Reject in its menu. Promote and Reject ask first in a dialog; each verdict is
// POST /api/v1/proposals/verdict with the CSRF token. Its state is unchanged until then.

const TOKEN = "tok_proposals";
const SLOW = { timeout: 5_000 };
const cases = (verdict: "bug" | "pass") => [{ id: "1", expect: "should_flag" as const, verdict }, { id: "2", expect: "should_pass" as const, verdict: "pass" as const }];

const row = (over: Partial<ProposalRow> = {}): ProposalRow => ({
  id: "prop_1", state: "pending", reason: null, error_code: "checks_failed", run_count: 3, file: "prompts/review.md", why: "The reviewer missed failing tests.",
  diff: "--- a/prompts/review.md\n+++ b/prompts/review.md\n@@ -1,1 +1,2 @@\n-REVIEW\n+REVIEW\n+Check the tests.", before: { cases: cases("pass"), catch_rate: 0, false_alarm_rate: 0 },
  after: { cases: cases("bug"), catch_rate: 1, false_alarm_rate: 0 }, rules: null, needs_human_merge: true, decided_at: null, filed: false, filed_item: null, created_at: "2026-11-20T00:00:00.000Z",
  ...over,
});

let current: ProposalsView;
let posts: unknown[];

beforeEach(() => {
  current = { csrf_token: TOKEN, min_cases: 2, proposals: [row(), row({ id: "prop_2", state: "watching", run_count: 2, why: null, diff: null, before: null, after: null })] };
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { id: string; verdict: string };
      posts.push({ url, token: (init.headers as Record<string, string>)["x-csrf-token"], body });
      const state = { promote: "promoted", reject: "rejected", hold: "held" }[body.verdict]!;
      current = { ...current, proposals: current.proposals.map((p) => (p.id === body.id ? { ...p, state } : p)) };
      return new Response(JSON.stringify({ id: body.id, state, unchanged: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/v1/proposals") return new Response(JSON.stringify(current), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(ProposalsPage)));
}
const item = (id: string) => document.querySelector<HTMLElement>(`[data-proposal="${id}"]`)!;
const badge = (id: string) => item(id).querySelector("[data-level]")!.textContent;
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[data-dialog]")!;
const openMenu = (id: string) => fireEvent.click(within(item(id)).getByRole("button", { name: /^Actions for / }));
/** The row's "⋯" menu items, by label (the menu is closed again after). */
function menuItems(id: string): string[] {
  openMenu(id);
  const labels = within(item(id)).getAllByRole("menuitem").map((b) => b.textContent ?? "");
  openMenu(id);
  return labels;
}
const choose = (id: string, label: string): void => {
  openMenu(id);
  fireEvent.click(within(item(id)).getByRole("menuitem", { name: label }));
};

describe("Proposals page", () => {
  it("is a page at /app/proposals", () => {
    expect(routeFor("/app/proposals").page.label).toBe("Proposals");
    expect(PAGES.map((p) => p.path)).toContain("proposals");
  });

  it("shows each proposal with its evidence, Promote and a menu of the three verdicts; nothing is sent until one is chosen", async () => {
    show();
    const waiting = await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    expect(within(waiting).getAllByRole("listitem").map((li) => li.dataset.proposal)).toEqual(["prop_1"]);
    expect(item("prop_1").hasAttribute("data-list-row")).toBe(true);
    const evidence = item("prop_1").querySelector("[data-evidence]")!;
    expect(evidence.textContent).toBe("Real problems caught0% before, 100% afterWrong warnings0% before, 0% after");
    // One visible action, and it is not the page's primary button: every row has one.
    const promote = within(item("prop_1")).getByRole("button", { name: "Apply to the reviewer" });
    expect(promote.className).not.toContain("bg-accent");
    expect(menuItems("prop_1")).toEqual(["Apply to the reviewer", "Decide later", "Reject"]);
    expect(posts).toEqual([]);
    // A watching proposal is listed without a verdict.
    expect(within(item("prop_2")).queryAllByRole("button")).toEqual([]);
    expect(item("prop_2").textContent).toContain("At 2 the factory will suggest a fix.");
    expect(item("prop_2").textContent).not.toContain("Seen 2 of 2");
    expect(item("prop_2").textContent).toContain("Watching");
  });

  it("a watching row with min_cases 5 has no 'suggested fix' title; the card names are separate", async () => {
    current = { csrf_token: TOKEN, min_cases: 5, proposals: [row({ id: "w", state: "watching", run_count: 2, why: null, diff: null, before: null, after: null })] };
    show();
    await screen.findByRole("list", { name: "Still watching" }, SLOW);
    expect(item("w").textContent).not.toContain("suggested fix");
    expect(item("w").textContent).toContain("has failed 2 times. At 5 the factory will suggest a fix");
    expect((proposals as Record<string, string>)["proposals.others"]).toBeUndefined();
    expect(proposals["proposals.why"]).toBe("Why the factory thinks so (not checked)");
  });

  it("a withheld row keeps its rule ids inside Details, and an unknown skip code too", async () => {
    current = { csrf_token: TOKEN, min_cases: 2, proposals: [
      row({ id: "w", state: "withheld", rules: ["aws_key", "pem"], before: null, after: null }),
      row({ id: "s", state: "skipped", reason: "foo_bar", before: null, after: null }),
    ] };
    show();
    await screen.findByRole("list", { name: "Not made" }, SLOW);
    expect(item("w").textContent).not.toContain("suggested fix");
    const outside = (id: string) => { const c = item(id).cloneNode(true) as HTMLElement; c.querySelectorAll("details").forEach((d) => d.remove()); return c.textContent!; };
    expect(item("w").textContent).toContain("Held back because the draft may contain a secret. Nothing was applied and nothing needs you.");
    expect(outside("w")).not.toContain("aws_key");
    expect(item("w").querySelector("details")!.textContent).toContain("aws_key, pem");
    expect(outside("s")).toContain("Skipped. The factory could not say why. Details shows the code.");
    expect(outside("s")).not.toMatch(/foo.bar/);
    expect(item("s").querySelector("details")!.textContent).toContain("foo_bar");
  });

  it("a promoted row links to its work item, a rejected one says no change was made", async () => {
    current = { csrf_token: TOKEN, min_cases: 2, proposals: [
      row({ id: "p", state: "promoted", filed: true, filed_item: "wi_9" }),
      row({ id: "r", state: "rejected" }),
    ] };
    show();
    await screen.findByRole("list", { name: "Decided" }, SLOW);
    expect(item("p").textContent).toContain("Applied: a task to change the reviewer was started. Open it");
    expect(within(item("p")).getByRole("link", { name: "Open it" }).getAttribute("href")).toContain("/items/wi_9");
    expect(item("r").textContent).toContain("Rejected. No change was made.");
  });

  it("the verdict strings use the row words, not 'false alarms'", () => {
    const verdicts = Object.entries(proposals).filter(([k]) => k.startsWith("proposals.verdict"));
    for (const [, v] of verdicts) expect(v).not.toMatch(/false alarm|not measured/i);
    expect(proposals["proposals.falseAlarm"].toLowerCase()).toBe("wrong warnings");
    expect(proposals["proposals.verdictBetter"]).toContain("wrong warnings");
  });

  it("the texts name no file and no replay", () => {
    expect(proposals["proposals.title"]).toBe("Reviewer misses “{failure}” — suggested fix after it failed {count} times");
    expect(proposals["proposals.caseCount"]).toBe("Checked against {count} past failures");
    for (const key of ["title", "catch", "falseAlarm", "cases", "caseCount"] as const) expect(proposals[`proposals.${key}`]).not.toMatch(/\{file\}|replayed/);
  });

  it("the file, the case count and the change are only in Details, closed at first", async () => {
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    for (const id of ["prop_1", "prop_2"]) expect(item(id).querySelector("details")!.open).toBe(false);
    const details = item("prop_1").querySelector("details")!;
    expect(details.querySelector("summary")!.textContent).toBe("Details");
    expect(details.textContent).toContain("Fileprompts/review.md");
    expect(details.textContent).toContain("Test casesChecked against 2 past failures");
    expect(details.querySelector("pre")!.textContent).toContain("+Check the tests.");
    // A row with no evidence and no change still names its file there.
    expect(item("prop_2").querySelector("details")!.textContent).toBe("DetailsFileprompts/review.md");
    for (const d of document.querySelectorAll("details")) d.remove();
    expect(document.body.innerHTML).not.toMatch(/prompts\/review\.md|past failures/);
  });

  it.each([
    ["Better: it would have caught 10 more of every 100 real problems, with no extra wrong warnings.", [0.6, 0.1], [0.7, 0.1]],
    ["Better: it would have caught 5 more of every 100 real problems, with no extra wrong warnings.", [0.6, 0.1], [0.65, 0.1]],
    ["Better: it would have caught 10 more of every 100 real problems, with fewer wrong warnings.", [0.6, 0.2], [0.7, 0.1]],
    ["Worse: more wrong warnings.", [0.6, 0.1], [0.9, 0.2]],
    ["Worse: it would have caught fewer real problems.", [0.6, 0.2], [0.5, 0.1]],
    ["Same: no change in real problems caught or wrong warnings.", [0.6, 0.1], [0.6, 0.1]],
    // Compared as the whole percents the row shows, so a hidden fraction is no change.
    ["Same: no change in real problems caught or wrong warnings.", [0.601, 0.101], [0.604, 0.104]],
    ["Not tested yet. The factory checks it against the 2 past failures before you can decide.", [0.6, null], [0.7, 0.1]],
    ["Not tested yet. The factory checks it against the 2 past failures before you can decide.", [0.6, 0.1], [null, 0.1]],
  ] as const)("one verdict line above the numbers: %s", async (verdict, b, a) => {
    const evidence = ([catch_rate, false_alarm_rate]: readonly [number | null, number | null]) => ({ cases: cases("bug"), catch_rate, false_alarm_rate });
    current = { ...current, proposals: [row({ before: evidence(b), after: evidence(a) }), row({ id: "prop_2", before: null, after: null })] };
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    expect(item("prop_1").querySelector("[data-evidence]")!.previousElementSibling!.textContent).toBe(verdict);
    expect(item("prop_2").textContent).not.toMatch(/Better:|Worse:|Same:|Not tested/);
  });

  it("a waiting row says what its button does, and its badge does not repeat the card's title", async () => {
    show();
    const waiting = await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    expect(within(waiting).getByRole("button", { name: "Apply to the reviewer" })).toBeTruthy();
    expect(item("prop_1").textContent).toContain("This starts a task to change the reviewer. You still approve it before it goes live.");
    expect(badge("prop_1")).toBe("Needs your decision");
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.firstChild!.textContent)).toEqual(["Waiting for you", "Still watching"]);
    expect(Object.values(proposals).filter((text) => text.includes("approve plans"))).toEqual([]);
  });

  it("a held proposal does not offer Hold", async () => {
    current = { ...current, proposals: [row({ state: "held" })] };
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    expect(menuItems("prop_1")).toEqual(["Apply to the reviewer", "Reject"]);
  });

  it("Hold sends its verdict at once with the CSRF token", async () => {
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    choose("prop_1", "Decide later");
    await waitFor(() => expect(posts).toEqual([{ url: "/api/v1/proposals/verdict", token: TOKEN, body: { id: "prop_1", verdict: "hold" } }]));
    await waitFor(() => expect(item("prop_1").textContent).toContain("On hold"));
  });

  it.each([
    ["Apply to the reviewer", "promote", "Applied", (): void => { fireEvent.click(within(item("prop_1")).getByRole("button", { name: "Apply to the reviewer" })); }],
    ["Apply to the reviewer", "promote", "Applied", (): void => choose("prop_1", "Apply to the reviewer")],
    ["Reject", "reject", "Rejected", (): void => choose("prop_1", "Reject")],
  ])("%s asks first in a dialog, and sends only on confirm", async (label, verdict, badge, open) => {
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    open();
    expect(dialog().querySelector("h2")!.textContent).toBe(`${label}: Reviewer misses “Project checks failed” — suggested fix after it failed 3 times`);
    expect(dialog().querySelector("[data-dialog-consequence]")!.textContent).toContain("You cannot undo this.");
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog()).getByRole("button", { name: label }));
    await waitFor(() => expect(posts).toEqual([{ url: "/api/v1/proposals/verdict", token: TOKEN, body: { id: "prop_1", verdict } }]));
    await waitFor(() => expect(document.querySelector("dialog[data-dialog]")).toBeNull());
    await waitFor(() => expect(item("prop_1").textContent).toContain(badge));
  });

  it("Cancel in the dialog sends nothing", async () => {
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    choose("prop_1", "Reject");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector("dialog[data-dialog]")).toBeNull());
    expect(posts).toEqual([]);
    expect(badge("prop_1")).toBe("Needs your decision");
  });

  it("without the token (no right to decide) shows no verdict buttons", async () => {
    current = { ...current, csrf_token: null };
    show();
    await screen.findByRole("list", { name: "Waiting for you" }, SLOW);
    expect(within(item("prop_1")).queryAllByRole("button", { name: /Apply|Decide|Reject/ })).toEqual([]);
    expect(item("prop_1").textContent).toContain("Open the dashboard from this computer to decide.");
  });

  it("an empty list says when one comes, links to the failures it comes from, and gives a question for the chat", async () => {
    current = { csrf_token: TOKEN, min_cases: 2, proposals: [] };
    show();
    const empty = (await screen.findByText("No proposals yet", undefined, SLOW)).closest<HTMLElement>("[data-empty]")!;
    expect(empty.querySelector("svg")).not.toBeNull();
    expect(empty.textContent).toContain("Once a day the factory looks for failures that keep coming back.");
    expect(within(empty).getByRole("link", { name: "See recent failures" }).getAttribute("href")).toBe("/app/health?tab=failures");
    expect(empty.textContent).toContain("or ask in chat: try 'which failures keep coming back?'");
  });
});
