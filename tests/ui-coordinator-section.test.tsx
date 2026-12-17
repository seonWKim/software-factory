// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// The Work page's Coordinator card (design 09-dashboard-system): above the work list, its switch (a press sets the
// `coordinator` setting through POST /api/v1/settings; a refusal shows under the card), its current
// activity, the next check and the recent actions with the task title, outcome and Details (command, ids, reason, transcript). Every read
// is a fake fetch; no model and no remote service is called.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A variable path keeps the view's JSX out of the test type check, as the evals page test does.
const VIEW_MODULE = "../web/src/views/tasks/work-tab.js";
const { WorkTab } = (await import(/* @vite-ignore */ VIEW_MODULE)) as { WorkTab: FunctionComponent<{ switcher: null; toTasks: () => void }> };

const NEXT = "2099-01-01T00:15:00.000Z";
const ACTION = { cycle_id: "cyc_1", work_item_id: "wi_1", at: "2026-11-27T09:00:00.000Z" };
const status = (over: Record<string, unknown> = {}) => ({
  as_of: "2026-11-27T09:05:00.000Z", on: true, next_check_at: NEXT,
  actions: [
    { ...ACTION, seq: 2, command: "approve", outcome: "refused", reason: "tier 3 is above the limit", transcript: null },
    { ...ACTION, seq: 1, command: "merge", outcome: "requested", reason: "checks passed", transcript: "transcripts/coordinator/cyc_1.json" },
  ],
  ...over,
});
const EMPTY_LIST = { items: [], counts: { open: 0, running: 0 }, facets: { state: {}, allStates: 0 }, as_of: "2026-11-27T09:05:00.000Z" };
const WITH_TITLES = { ...EMPTY_LIST, items: [{
  id: "wi_1", source: { type: "github_issue", id: "o/r#1", link: "https://github.com/o/r/issues/1" }, title: "Fix the login page",
  item_phase: "running", reason_code: "person", stage: "RUNNING", tier: 2, kind: null, blocked_on: "none", blocked_reason: null, close_reason: null,
  run_status: null, change_ref: null, change_url: null, issue: { number: 1, url: "https://github.com/o/r/issues/1" }, since: "2026-11-27T09:00:00.000Z",
  updated_at: "2026-11-27T09:00:00.000Z", version: 1, dependents: 0, conflicts: { automatic: 0, person: 0 },
}] };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

let answer: unknown;
/** Whether the items read knows the actions' task. */
let titled: boolean;
/** What POST /api/v1/settings answers: a set stores the value (the next coordinator read shows it), a refusal does not. */
let refusal: string | null;
let writes: { body: unknown; token: string | null }[];
beforeEach(() => {
  answer = status();
  titled = true;
  refusal = null;
  writes = [];
  history.replaceState(null, "", "/app/tasks?tab=work");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    if (path === "/api/v1/settings" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { key: string; value: string };
      writes.push({ body, token: new Headers(init.headers).get("x-csrf-token") });
      if (refusal !== null) return new Response(JSON.stringify({ error: refusal }), { status: 403, headers: { "content-type": "application/json" } });
      const on = body.value === "true";
      answer = status({ on, next_check_at: on ? null : NEXT, actions: [] });
      return json({ ok: true, lines: [`coordinator = ${body.value}`] });
    }
    if (path === "/api/v1/session") return json({ as_of: "2026-11-27T09:05:00.000Z", csrf_token: "tok", commands_enabled: true, actor: "owner", actor_source: "config" });
    if (path === "/api/v1/coordinator") return json(answer);
    if (path === "/api/v1/items") return json(titled ? WITH_TITLES : EMPTY_LIST);
    return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function card() {
  render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(WorkTab, { switcher: null, toTasks: () => undefined })));
  return await screen.findByRole("region", { name: "Coordinator" });
}
const rows = (c: HTMLElement) => [...c.querySelectorAll("[data-coordinator-action]")] as HTMLElement[];

describe("the Coordinator card", () => {
  it("sits above the work list, which follows it", async () => {
    titled = false;
    const c = await card();
    const list = await screen.findByText("No work item yet");
    expect(c.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the activity, the 15-minute interval, the next check and the actions newest first", async () => {
    const c = await card();
    expect(await within(c).findByText("On: checking the work items.")).toBeTruthy();
    expect(within(c).getByText("Checks every 15 minutes.")).toBeTruthy();
    expect(within(c).getByText(/^Next check in /)).toBeTruthy();
    expect(rows(c).map((r) => r.getAttribute("data-coordinator-action"))).toEqual(["cyc_1:2", "cyc_1:1"]);
  });

  it("names the task as a link to its page, with the outcome prefix, and shows no bare command word outside Details", async () => {
    const c = await card();
    await within(c).findByText("Waiting for you");
    const [refused, requested] = rows(c);
    const link = within(requested!).getByRole("link", { name: "Merged: Fix the login page" });
    expect(link.getAttribute("href")).toBe("/app/items/wi_1");
    expect(within(refused!).getByRole("link", { name: "Not merged: Fix the login page" })).toBeTruthy();
    const details = requested!.querySelector("details")!;
    const bare = [...requested!.querySelectorAll("*")].filter((e) => e.textContent === "merge" && !details.contains(e));
    expect(bare).toEqual([]);
    expect(within(details).getByText("merge")).toBeTruthy();
    expect(within(c).getByText("Automatic merges")).toBeTruthy();
    expect(within(c).getByText("The factory merges changes with little risk that are ready, without asking you. It checks every 15 minutes.")).toBeTruthy();
  });

  it("falls back to Untitled item when no title is found", async () => {
    titled = false;
    const c = await card();
    await within(c).findByText("Waiting for you");
    expect(within(rows(c)[1]!).getByRole("link", { name: "Merged: Untitled item" })).toBeTruthy();
  });

  it("says a refusal in a plain sentence with a next step, and keeps the stored reason under Details", async () => {
    answer = status({ actions: [{ ...ACTION, seq: 1, command: "merge", outcome: "refused", reason: "the work item was not found", transcript: null }] });
    const c = await card();
    await within(c).findByText("The factory did not merge this task. Open the task to see what it needs.");
    const [row] = rows(c) as [HTMLElement];
    const details = row.querySelector("details")!;
    expect(details.contains(within(row).getByText("the work item was not found"))).toBe(true);
    expect(details.contains(within(row).getByText("The factory did not merge this task. Open the task to see what it needs."))).toBe(false);
  });

  it("puts the ids and the transcript copy under Details, the copy only when a transcript is stored", async () => {
    const c = await card();
    await within(c).findByText("Waiting for you");
    const [refused, requested] = rows(c);
    expect(within(refused!).queryByRole("button", { name: "Copy transcript link" })).toBeNull();
    expect(within(requested!).getByText("Cycle cyc_1, action 1")).toBeTruthy();
    expect(within(requested!).getByRole("button", { name: "Copy transcript link" })).toBeTruthy();
    expect(within(requested!).getByText("Details")).toBeTruthy();
  });

  it("gives each outcome its own badge text", async () => {
    const outcomes = ["requested", "refused", "skipped", "failed"];
    answer = status({ actions: outcomes.map((outcome, i) => ({ ...ACTION, seq: i + 1, command: "merge", outcome, reason: "x", transcript: null })) });
    const c = await card();
    await within(c).findByText("Nothing to do");
    expect(rows(c).length).toBe(outcomes.length);
    for (const text of ["Merged", "Waiting for you", "Nothing to do", "Failed, retries on the next check"]) expect(within(c).getByText(text)).toBeTruthy();
    expect(within(c).getByText("Skipped: Fix the login page")).toBeTruthy();
  });

  it("shows the off state: no cadence, no next check and no empty state", async () => {
    answer = status({ on: false, next_check_at: null, actions: [] });
    const c = await card();
    const sw = await within(c).findByRole("switch", { name: "Merge ready changes automatically" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.getAttribute("aria-readonly")).toBeNull();
    expect(within(c).getByText("Off. Turn it on to start checking waiting work.")).toBeTruthy();
    expect(within(c).queryByText(/^Next check/)).toBeNull();
    expect(within(c).queryByText("Checks every 15 minutes.")).toBeNull();
    expect(within(c).queryByText("No actions yet")).toBeNull();
  });

  it("shows the on state with no action: the cadence, the activity and the empty state", async () => {
    answer = status({ on: true, next_check_at: null, actions: [] });
    const c = await card();
    expect(await within(c).findByText("On: waiting for its first check.")).toBeTruthy();
    expect(within(c).getByText("Checks every 15 minutes.")).toBeTruthy();
    expect(within(c).getByText("No actions yet")).toBeTruthy();
  });

  it("lists the recent actions when off", async () => {
    answer = status({ on: false, next_check_at: null });
    const c = await card();
    await within(c).findByText("Off. Turn it on to start checking waiting work.");
    expect(rows(c).length).toBe(2);
  });

  it("turns the coordinator on with one press: one settings write of coordinator=true, then the card reads it again", async () => {
    answer = status({ on: false, next_check_at: null, actions: [] });
    const c = await card();
    await within(c).findByText("Off. Turn it on to start checking waiting work.");
    fireEvent.click(within(c).getByRole("switch", { name: "Merge ready changes automatically" }));
    expect(await within(c).findByText("On: waiting for its first check.")).toBeTruthy();
    expect(writes.map((w) => w.body)).toEqual([{ action: "set", key: "coordinator", value: "true" }]);
    expect(writes[0]!.token).toBe("tok");
    expect(within(c).getByRole("switch", { name: "Merge ready changes automatically" }).getAttribute("aria-checked")).toBe("true");
  });

  it("turns it off with coordinator=false", async () => {
    const c = await card();
    await within(c).findByText("On: checking the work items.");
    fireEvent.click(within(c).getByRole("switch", { name: "Merge ready changes automatically" }));
    expect(await within(c).findByText("Off. Turn it on to start checking waiting work.")).toBeTruthy();
    expect(writes.map((w) => w.body)).toEqual([{ action: "set", key: "coordinator", value: "false" }]);
  });

  it("shows a refusal under the card and keeps the switch at its stored value", async () => {
    answer = status({ on: false, next_check_at: null, actions: [] });
    refusal = "Only the owner can change coordinator.";
    const c = await card();
    await within(c).findByText("Off. Turn it on to start checking waiting work.");
    const sw = within(c).getByRole("switch", { name: "Merge ready changes automatically" });
    fireEvent.click(sw);
    expect((await within(c).findByRole("alert")).textContent).toBe("Only the owner can change coordinator.");
    expect(writes).toHaveLength(1);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(within(c).getByText("Off. Turn it on to start checking waiting work.")).toBeTruthy();
    expect((sw as HTMLButtonElement).disabled).toBe(false);
  });

  it("draws only shared components: no raw control and no English text in the view", () => {
    const src = readFileSync(join(import.meta.dirname, "../web/src/views/coordinator-card.tsx"), "utf8");
    expect(src).not.toMatch(/<(button|input|select|textarea|table|h[1-6])\b/);
    for (const name of ["Card", "ListRow", "Switch", "Badge", "EmptyState", "Disclosure", "Button"]) expect(src).toContain(`<${name}`);
    expect(src).not.toMatch(/>\s*[A-Z][a-z]+ [a-z]+[^<{]*</);
    // The list box is the shared LIST_BOX (its phone border handling), not a hand-written copy of its classes.
    expect(src).toContain("LIST_BOX");
    expect(src).not.toMatch(/className="[^"]*\bborder border-border/);
  });
});
