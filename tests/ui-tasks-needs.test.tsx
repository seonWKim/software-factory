// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ItemRow } from "../web/src/api.js";
import { SLOW, TOKEN, card, json, item, menuItems, reset, row, s, show, teardown, view } from "./ui-tasks-fixtures.js";

beforeEach(reset);
afterEach(teardown);

// Needs you: the section above the list and the work item state on a task row (design 09-dashboard-tasks, 09-dashboard-item).

describe("Needs you", () => {
  const section = () => screen.findByRole("region", { name: "Needs you" }, SLOW);

  it("lists a waiting item with no task as one compact list under its group label, with its count, its Approve button, no state badge and no table header", async () => {
    s.items = [item("wi_x", { title: "Approve the spec", item_phase: "needs_approval", commands: [{ name: "approve", usage: "/approve", description: "approve", allowed: true, reason: null }] }), item("wi_run", { title: "Busy", item_phase: "running" })];
    await show();
    const el = await section();
    expect(within(el).getByText("Approve the spec")).toBeTruthy();
    expect(within(el).getByRole("heading", { name: "Approve" })).toBeTruthy();
    expect(el.querySelector("h2 + span")!.textContent).toBe("1");
    expect(within(el).queryByText("Needs approval")).toBeNull();
    const r = el.querySelector<HTMLElement>('li[data-key="wi_x"]')!;
    expect(within(r).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["More commands", "Approve: Approve the spec"]);
    expect(menuItems(r)).not.toContain("Approve");
    expect(within(el).queryByText("Busy")).toBeNull();
    expect(el.querySelector("table, thead, th")).toBeNull();
    expect(el.textContent).not.toMatch(/Mergeable|spec ready/);
  });

  const command = (name: string, extra: object = {}) => ({ name, usage: `/${name}`, description: name, allowed: true, reason: null, ...extra });
  /** The first item of a Needs you row's menu (the menu stays open). */
  const primaryOf = async (id: string) => {
    const row = (await section()).querySelector<HTMLElement>(`li[data-key="${id}"]`)!;
    menuItems(row);
    return row.querySelector<HTMLButtonElement>("[role=menu] [role=menuitem]")!;
  };

  it("a plan that changes nothing here is a row to answer: it says so, its button is Open, and no control approves it", async () => {
    const nothing = { changes_nothing: true };
    s.items = [item("wi_n", { title: "Already done", item_phase: "needs_approval", commands: [command("reject", nothing), command("revise", nothing)] })];
    await show();
    const el = await section();
    const r = el.querySelector<HTMLElement>('li[data-key="wi_n"]')!;
    expect(within(el).queryByRole("heading", { name: "Approve" })).toBeNull();
    expect(r.querySelector("[data-need]")!.textContent).toBe("This plan changes nothing here. Reject it to close it, or revise it to get a different plan.");
    expect(r.querySelector("[data-open]")).not.toBeNull();
    expect(r.querySelector("[data-action=approve]")).toBeNull();
    expect((await primaryOf("wi_n")).dataset.action).toBe("reject");
  });

  it("a row's first menu item is the approve or resolve its block reason accepts, whatever the API's order; Retry only when neither is accepted; each carries data-action", async () => {
    s.items = [
      item("wi_a", { title: "Approve first", item_phase: "needs_you", commands: ["retry", "reject", "approve"].map((n) => command(n)) }),
      item("wi_r", { title: "Resolve first", item_phase: "needs_you", commands: ["retry", "resolve"].map((n) => command(n)) }),
      item("wi_t", { title: "Only retry", item_phase: "needs_you", commands: ["retry", "revise"].map((n) => command(n)) }),
      item("wi_n", { title: "Approve not allowed", item_phase: "needs_you", commands: [command("approve", { allowed: false, reason: "no role" }), command("retry")] }),
      item("wi_o", { title: "Nothing to send", item_phase: "needs_you", commands: [command("reject")] }),
    ];
    await show();
    const want = {
      wi_a: ["Approve", "approve"], wi_r: ["Answer", "resolve"], wi_t: ["Retry", "retry"], wi_n: ["Retry", "retry"], wi_o: ["Reject", "reject"],
    };
    for (const [id, [label, action]] of Object.entries(want)) {
      const b = await primaryOf(id);
      expect({ id, label: b.textContent, action: b.dataset.action }).toEqual({ id, label, action });
    }
    // With no primary command (only Reject) the row has no p shortcut.
    expect((await section()).querySelector('li[data-key="wi_o"] [data-shortcut]')).toBeNull();
  });

  it("from the third identical stop (repeated_stop) the primary is Revise, else Reject, not Retry; a permission ask still comes first; neither allowed keeps the order", async () => {
    const rep = (n: string, extra: object = {}) => command(n, { repeated_stop: true, ...extra });
    s.items = [
      item("wi_v", { title: "Revise it", item_phase: "needs_you", commands: ["retry", "reject", "revise"].map((n) => rep(n)) }),
      item("wi_j", { title: "Reject it", item_phase: "needs_you", commands: ["retry", "reject"].map((n) => rep(n)) }),
      item("wi_k", { title: "Revise not allowed", item_phase: "needs_you", commands: [rep("retry"), rep("revise", { allowed: false, reason: "no role" }), rep("reject")] }),
      item("wi_q", { title: "Asked paths", item_phase: "needs_you", commands: [rep("retry", { paths: ["docs/y.md"] }), rep("revise"), rep("reject")] }),
      item("wi_z", { title: "Neither allowed", item_phase: "needs_you", commands: [rep("retry"), rep("revise", { allowed: false, reason: "no" }), rep("reject", { allowed: false, reason: "no" })] }),
      item("wi_once", { title: "Not repeated", item_phase: "needs_you", commands: ["retry", "revise", "reject"].map((n) => command(n)) }),
    ];
    await show();
    const want = {
      wi_v: ["Revise", "revise"], wi_j: ["Reject", "reject"], wi_k: ["Reject", "reject"], wi_q: ["Allow and retry", "retry"], wi_z: ["Retry", "retry"], wi_once: ["Retry", "retry"],
    };
    for (const [id, [label, action]] of Object.entries(want)) {
      const b = await primaryOf(id);
      expect({ id, label: b.textContent, action: b.dataset.action }).toEqual({ id, label, action });
    }
    // Revise needs feedback: its primary opens the form and sends nothing yet.
    const b = await primaryOf("wi_v");
    await waitFor(() => expect(b.disabled).toBe(false), SLOW);
    fireEvent.click(b);
    expect(await screen.findByRole("dialog", {}, SLOW)).toBeTruthy();
    expect(s.posts.some((p) => p.url.endsWith("/commands"))).toBe(false);
  });

  it("a permission ask shows the command that allows its paths, not Retry, and sends them as +paths", async () => {
    const paths = ["web/src/x.tsx", "docs/y.md"];
    s.items = [item("wi_p", {
      title: "May I edit these paths?", item_phase: "needs_you", need: { reason: "May I edit these paths?" },
      commands: [command("retry", { paths }), command("revise"), command("reject")],
    })];
    await show();
    const b = await primaryOf("wi_p");
    expect(b.textContent).toBe("Allow and retry");
    expect(b.textContent).not.toBe("Retry");
    expect(b.dataset.action).toBe("retry");
    await waitFor(() => expect(b.disabled).toBe(false), SLOW);
    fireEvent.click(b);
    await waitFor(() => expect(s.posts.some((p) => p.url.endsWith("/commands"))).toBe(true), SLOW);
    const sent = s.posts.filter((p) => p.url.endsWith("/commands")).map((p) => JSON.parse(String(p.init.body)));
    expect(sent).toEqual([{ command: "retry", note: "+paths web/src/x.tsx docs/y.md" }]);
  });

  it("notes each ready-to-merge item that shares a changed file with another ready item, naming the path and the other item", async () => {
    const ready = { item_phase: "ready_to_merge", merge: { enabled: true, reason: null } };
    s.items = [
      item("wi_m1", { ...ready, title: "First ready", overlaps: [{ id: "wi_m2", title: "Second ready", source_id: "local:wi_m2", paths: ["src/a.ts"] }] }),
      item("wi_m2", { ...ready, title: "Second ready", overlaps: [{ id: "wi_m1", title: "First ready", source_id: "local:wi_m1", paths: ["src/a.ts", "src/b.ts"] }] }),
      item("wi_m3", { ...ready, title: "Alone", overlaps: [] }),
    ];
    await show();
    const notes = await screen.findByRole("list", { name: "Ready to merge items that change the same files" }, SLOW);
    const text = [...notes.querySelectorAll("li")].map((li) => li.textContent);
    expect(text).toEqual([
      "First ready and Second ready both change src/a.ts. Merge one first, then check the other.",
      "Second ready and First ready both change 2 files, src/a.ts among them. Merge one first, then check the other.",
    ]);
    expect(notes.textContent).not.toContain("Alone");
    expect(notes.querySelector("a")!.getAttribute("href")).toBe("/app/items/wi_m1");
  });

  it("shows no overlap note when no ready item shares a file", async () => {
    s.items = [item("wi_m3", { item_phase: "ready_to_merge", merge: { enabled: true, reason: null }, title: "Alone", overlaps: [] })];
    await show();
    await screen.findByRole("region", { name: "Needs you" }, SLOW);
    expect(screen.queryByRole("list", { name: "Ready to merge items that change the same files" })).toBeNull();
  });

  it("is not rendered when nothing waits", async () => {
    s.items = [item("wi_run", { title: "Busy", item_phase: "running" })];
    await show();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => u === "/api/v1/items")).toBe(true));
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("a task whose work waits on a merge has Merge first in its row's one menu, before the task's own actions, and the item is a row of the section too", async () => {
    s.items = [item("wi_1", { title: "Ship it", item_phase: "ready_to_merge", merge: { enabled: true, reason: null }, merge_check: { state: "mergeable", conflicts: [], head_sha: "a", base_sha: "b", checked_at: "2026-11-12T00:00:00.000Z" } } as Partial<ItemRow>)];
    await show();
    expect(await within(card("tk_built")).findByText("Ready to merge", {}, SLOW)).toBeTruthy();
    expect(within(card("tk_built")).getAllByRole("button", { name: /More/ })).toHaveLength(1);
    const items = menuItems(card("tk_built"));
    expect(items[0]).toBe("Merge");
    expect(items.slice(-3)).toEqual(["Projects…", "Delete", "Copy ID"]);
    expect(within(card("tk_built")).queryByRole("button", { name: "Work item state: tk_built" })).toBeNull();
    const el = await section();
    expect([...el.querySelectorAll<HTMLElement>("li[data-key]")].map((r) => r.dataset.key)).toEqual(["wi_1"]);
    expect(el.querySelector("h2 + span")!.textContent).toBe("1");
  });

  it("a waiting item whose task is done stays in the section; the done row keeps its plain state", async () => {
    s.items = [item("wi_1", { title: "Ship it", item_phase: "needs_approval" })];
    s.current = view({ projects: [{ list: null, tasks: [{ ...row("tk_built", { work_item_id: "wi_1" }), done_at: "2026-11-12T08:00:00.000Z" }, row("tk_inbox")] }] });
    await show();
    expect(within(await section()).getByText("Ship it")).toBeTruthy();
    // The done row is in the Done group, closed until opened.
    fireEvent.click(screen.getByText("1 done").closest("summary")!);
    expect(await within(card("tk_built")).findByRole("button", { name: "Work item state: tk_built" }, SLOW)).toBeTruthy();
    expect(within(card("tk_built")).queryByRole("link", { name: "Open" })).toBeNull();
    expect(within(card("tk_built")).queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("an item on an open task's row and one with no task are each listed once in the section; a stuck item is not", async () => {
    s.items = [item("wi_1", { title: "Linked", item_phase: "needs_approval" }), item("wi_x", { title: "Loose", item_phase: "needs_approval" }), item("wi_s", { title: "Stuck", item_phase: "stuck", blocked_on: "none" })];
    await show();
    const el = await section();
    expect([...el.querySelectorAll<HTMLElement>("li[data-key]")].map((r) => r.dataset.key)).toEqual(["wi_1", "wi_x"]);
    expect(el.querySelector("h2 + span")!.textContent).toBe("2");
    expect(within(el).queryByText("Stuck")).toBeNull();
  });

  it("a built task shows its work item's state", async () => {
    s.items = [item("wi_1", { item_phase: "ready_to_merge" })];
    await show();
    expect(await within(card("tk_built")).findByText("Ready to merge", {}, SLOW)).toBeTruthy();
  });

  it("a merged item reads Merged, and the state opens a dialog with the full-page link", async () => {
    // The server gives a completed close the state merged (src/ui/priority.ts closedLevel).
    s.items = [item("wi_1", { item_phase: "merged", close_reason: "completed", stage: "CLOSED" })];
    await show();
    expect(await within(card("tk_built")).findByText("Merged", {}, SLOW)).toBeTruthy();
    fireEvent.click(within(card("tk_built")).getByRole("button", { name: "Work item state: tk_built" }));
    const dialog = document.querySelector<HTMLElement>("[data-dialog]")!;
    expect(within(dialog).getByRole("link", { name: "Open the full item page" }).getAttribute("href")).toBe("/app/items/wi_1");
  });

  const STALE = { error: "Missing or stale x-csrf-token; reload the page.", code: "stale_csrf" };
  const mergeRow = () => item("wi_m", { title: "Task title that keeps its space", item_phase: "ready_to_merge", merge: { enabled: true, reason: null } });
  const workRow = async (id: string) => {
    return (await section()).querySelector<HTMLElement>(`li[data-key="${id}"]`)!;
  };
  const pressMerge = async (row: HTMLElement) => {
    // The session read turns the row's Merge on.
    const merge = row.querySelector<HTMLButtonElement>("button[data-action=merge]")!;
    await waitFor(() => expect(merge.disabled).toBe(false), SLOW);
    fireEvent.click(merge);
  };

  it("a Merge refused for a stale token reads the session once, retries with the new token and shows the merge state, not the error", async () => {
    s.items = [mergeRow()];
    s.sessionTokens = [TOKEN, "tok_fresh"];
    s.commandAnswers = [{ status: 403, body: STALE }, { status: 202, body: { request_id: "app:1", seq: 1, command: "merge", work_item_id: "wi_m" } }];
    await show();
    const row = await workRow("wi_m");
    await pressMerge(row);
    await waitFor(() => expect(row.querySelector("button[data-action=merge]")!.textContent).toBe("Merging…"), SLOW);
    const sent = s.posts.filter((p) => p.url.endsWith("/commands")).map((p) => new Headers(p.init.headers).get("x-csrf-token"));
    expect(sent).toEqual([TOKEN, "tok_fresh"]);
    expect(s.sessionReads).toBe(2);
    expect(row.textContent).not.toContain(STALE.error);
  });

  it("a Merge whose retry is refused again shows the error once, on its own line under the title and details, outside the menu", async () => {
    s.items = [mergeRow()];
    s.commandAnswers = [{ status: 403, body: STALE }];
    await show();
    const row = await workRow("wi_m");
    await pressMerge(row);
    const error = await within(row).findByRole("alert", {}, SLOW);
    expect(error.textContent).toBe(STALE.error);
    expect(s.posts.filter((p) => p.url.endsWith("/commands")).map((p) => new Headers(p.init.headers).get("x-csrf-token"))).toEqual([TOKEN, TOKEN]);
    const actions = row.querySelector<HTMLElement>("[data-need-commands]")!;
    expect(actions.contains(error)).toBe(false);
    // The ItemRow's own line for it, after the title's; the menu cell stays one button wide.
    expect(error.closest("[data-row-error]")).not.toBeNull();
    const line = error.closest<HTMLElement>("[data-row-second]")!;
    expect(line.parentElement).toBe(row);
    const title = within(row).getByRole("link", { name: "Task title that keeps its space" });
    expect(title.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.querySelector("[data-row-menu]")!.contains(error)).toBe(false);
    // The title keeps its space: up to two lines, never one cut line.
    expect(title.className).not.toContain("truncate");
    expect(title.querySelector("span")!.className).toContain("line-clamp-2");
  });

  it("a cause row's explanation is in full at every width: no truncation, no clamp", async () => {
    s.items = ["wi_h1", "wi_h2"].map((id) => item(id, { title: id, blocked_reason: "recurring_failure", cause: "stop_check_timed_out", need: { reason: null, anchor: null } }));
    await show();
    const why = (await section()).querySelector<HTMLElement>("[data-cause] [data-need]")!;
    expect(why.textContent).toBe("The tests ran past their time limit, so the factory stopped them. Retry when this computer is less busy. If it repeats, allow the tests more time.");
    for (let e: HTMLElement | null = why; e && !e.matches("li"); e = e.parentElement) expect(e.className).not.toMatch(/truncate|line-clamp/);
  });

  it("a checkbox still completes a task with the section on the page", async () => {
    s.items = [item("wi_1")];
    await show();
    fireEvent.click(within(card("tk_now")).getByRole("checkbox", { name: "Complete: tk_now" }));
    await waitFor(() => expect(s.posts.some((p) => p.url.includes("done"))).toBe(true), SLOW);
  });

  /** This browser's local storage as a map: jsdom's is off without a storage file. */
  const storage = (stored: Record<string, string> = {}) => {
    const m = new Map(Object.entries(stored));
    vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
    return m;
  };
  /** The fixture's fetch stub, with GET /api/v1/unreviewed-merges answered from `merges`. */
  const withMerges = (merges: object[]) => {
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (url === "/api/v1/unreviewed-merges" ? json(200, { as_of: "2026-11-12T00:00:00.000Z", merges }) : base(url, init))));
  };
  const merge = (ref: string, at: string, extra: object = {}) => ({ project: "o/r", change_ref: ref, change_url: null, review_url: `https://github.com/o/r/pull/${ref}`, checks_url: `https://github.com/o/r/pull/${ref}/checks`, check_verdict: null, merge_sha: "abc1234", merged_by: "x", recorded_at: at, ...extra });

  it("lists every ask and says how many are held until the review time", async () => {
    s.items = Array.from({ length: 10 }, (_, i) => item(`wi_${i}`, { title: `Ask ${i}`, rank_reason: i < 3 ? "Held until 09:00" : "Waiting for you", held: i < 3 }));
    await show();
    const el = await section();
    expect(el.querySelectorAll("li[data-key]").length).toBe(10);
    expect(within(el).getByText("3 held until 09:00")).toBeTruthy();
    expect(el.querySelector("h2 + span")!.textContent).toBe("7");
  });

  it("Merged without you lists merges since the last look with their checks and review links; Worth sampling lists failed first", async () => {
    const kept = storage({ "factory.needs-you.last-look": String(Date.parse("2026-11-10T00:00:00.000Z")) });
    withMerges([merge("3", "2026-11-12T00:00:00.000Z"), merge("2", "2026-11-11T00:00:00.000Z", { check_verdict: "failed" }), merge("1", "2026-11-01T00:00:00.000Z", { check_verdict: "reverted" })]);
    await show();
    const fresh = await screen.findByRole("region", { name: "Merged while you were away" }, SLOW);
    expect(fresh.querySelectorAll("li").length).toBe(2);
    expect(within(fresh).getAllByRole("link", { name: "Checks" })[0]!.getAttribute("href")).toBe("https://github.com/o/r/pull/3/checks");
    expect(within(fresh).getAllByRole("link", { name: "Review" })).toHaveLength(2);
    const sample = await screen.findByRole("region", { name: "Merged but never checked by you" }, SLOW);
    expect([...sample.querySelectorAll("li")].map((l) => l.querySelector("a")!.textContent)).toEqual(["PR #2", "PR #1", "PR #3"]);
    expect([...sample.querySelectorAll("[data-risk]")].map((r) => r.textContent)).toEqual(["Checks failed", "Reverted", "You haven't looked"]);
    expect(within(fresh).getByText("The factory merged these changes on its own since your last visit. Nothing to do unless one looks wrong.")).toBeTruthy();
    expect(within(sample).getByText("Open a few and look for mistakes. A failed or reverted change is listed first.")).toBeTruthy();
    expect(fresh.querySelector("[data-count]")!.textContent).toBe("2");
    expect(sample.querySelector("[data-count]")!.textContent).toBe("3");
    expect(screen.queryByRole("region", { name: "Merged without you" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Worth sampling" })).toBeNull();
    const tips = [...sample.querySelectorAll("[data-risk] [title]")].map((e) => e.getAttribute("title"));
    expect(tips).toEqual(["The checks failed on this change after it merged. Open Review to see what broke.", "This change was reverted after it merged. Open Review to see why."]);
    // The look was stored: this visit's time replaces the old one.
    expect(Number(kept.get("factory.needs-you.last-look"))).toBeGreaterThan(Date.parse("2026-11-12T00:00:00.000Z"));
  });

  it("a merge row's primary text is its PR title linked to the PR, '#N' secondary; the repository shows only when merges span repositories", async () => {
    storage();
    withMerges([merge("436", "2026-11-12T00:00:00.000Z", { title: "Seed golden cases: 5 clean merges" }), merge("162", "2026-11-11T00:00:00.000Z")]);
    await show();
    const sample = await screen.findByRole("region", { name: "Merged but never checked by you" }, SLOW);
    const rows = [...sample.querySelectorAll<HTMLElement>("li[data-key]")];
    const first = rows[0]!.querySelector("a")!;
    expect([first.textContent, first.getAttribute("href")]).toEqual(["Seed golden cases: 5 clean merges", "https://github.com/o/r/pull/436"]);
    expect(rows[0]!.querySelector("[data-ref]")!.textContent).toBe("#436");
    expect([...rows[0]!.querySelectorAll("[data-details] > *")].map((e) => e.textContent)).toEqual(["#436", "You haven't looked", "Checks", "Review"]);
    // A row recorded before titles were kept reads "PR #162", with no second number.
    expect(rows[1]!.querySelector("a")!.textContent).toBe("PR #162");
    expect(rows[1]!.querySelector("[data-ref]")).toBeNull();
    // One repository: it is named nowhere.
    expect(sample.textContent).not.toContain("o/r");
    expect(sample.querySelectorAll("h3")).toHaveLength(0);
    cleanup();
    withMerges([merge("5", "2026-11-12T00:00:00.000Z", { title: "A" }), merge("6", "2026-11-11T00:00:00.000Z", { project: "o/other", title: "B" })]);
    await show();
    const both = await screen.findByRole("region", { name: "Merged but never checked by you" }, SLOW);
    expect([...both.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["o/r", "o/other"]);
    expect(within(both).getByRole("list", { name: "Merged but never checked by you: o/other" }).textContent).toContain("B");
  });

  it("a first visit counts the last 7 days of merges", async () => {
    storage();
    const day = 24 * 3600 * 1000;
    withMerges([merge("9", new Date(Date.now() - 2 * day).toISOString()), merge("8", new Date(Date.now() - 20 * day).toISOString())]);
    await show();
    const fresh = await screen.findByRole("region", { name: "Merged while you were away" }, SLOW);
    expect(fresh.querySelectorAll("li").length).toBe(1);
  });

  it("puts Quick add after the cards and before the list", async () => {
    withMerges([merge("9", new Date().toISOString())]);
    s.items = [item("wi_1")];
    await show();
    const names = ["Needs you", "Merged while you were away", "Merged but never checked by you", "Open tasks"].map((n) => screen.getByRole("region", { name: n }));
    const input = document.querySelector("form, input")!;
    const order = [...names.slice(0, 3), input, names[3]!];
    for (let i = 1; i < order.length; i++) expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
