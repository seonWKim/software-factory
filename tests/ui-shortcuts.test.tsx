// @vitest-environment jsdom
// @ts-nocheck -- same reason as tests/data-page.test.tsx: tsconfig.test.json has no DOM and no JSX.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../web/src/App.js";
import { GO_KEYS, isQuickAddSubmit } from "../web/src/keys.js";

// The app's keyboard shortcuts (design §9): ⌘K search, g-keys, j/k/Enter on rows and ? for the list; none of them
// fires while focus is in a field.

const AT = "2026-11-07T00:00:00.000Z";
const row = (id: string, title: string, level: string) => ({
  id, title, item_phase: level, reason_code: "person", since: AT, source: { id: `local:${id}`, type: "local", link: "" }, change_ref: null, change_url: null, issue: null, why: null, need: null, commands: [], merge: null, stage: "SPEC", blocked_reason: null,
});
const RESPONSES: Record<string, unknown> = {
  "/api/v1/overview": { as_of: AT, stages: {}, needs_you: 2, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 }, factory: null, system_actions: [] },
  "/api/v1/items": { as_of: AT, total: 2, items: [row("wi_1", "First spec", "needs_approval"), row("wi_2", "Second spec", "needs_approval")], facets: { state: {}, allStates: 2 }, counts: { open: 0, running: 1 } },
  "/api/v1/pauses": { as_of: AT, csrf_token: null, pauses: [] },
  "/api/v1/runs": { as_of: AT, runs: [] },
  "/api/v1/queue": { as_of: AT, queue: [] },
};

beforeEach(() => {
  history.replaceState(null, "", "/app/tasks");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const closedRow = { ...row("wi_9", "Transfer actor second", "closed"), stage: "CLOSED", close_reason: "completed" };
    const body = url === "/api/v1/items?closed=1"
      ? { ...(RESPONSES["/api/v1/items"] as object), items: [closedRow, row("wi_1", "First spec", "needs_approval"), row("wi_2", "Second spec", "needs_approval")] }
      : RESPONSES[url.split("?")[0]!];
    return body === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <App />
      <input aria-label="field" />
      <textarea aria-label="area" />
      <select aria-label="pick"><option>a</option></select>
      <div aria-label="edit" contentEditable suppressContentEditableWarning tabIndex={0} />
    </QueryClientProvider>,
  );
}
const fields = () => [screen.getByLabelText("field"), screen.getByLabelText("area"), screen.getByLabelText("pick"), screen.getByLabelText("edit")];
const press = (key: string, init: KeyboardEventInit = {}, target: Element | Document = document.body) => fireEvent.keyDown(target, { key, ...init });

describe("shortcuts", () => {
  // Below 820px the page has no second column, so its own switch says which tab is open.
  const narrow = () => vi.stubGlobal("innerWidth", 819);

  it("g w and g a both open the Tasks page's Work tab, from Tasks too; g n, g i and g u do nothing", async () => {
    narrow();
    history.replaceState(null, "", "/app/tasks");
    mount();
    expect(await screen.findByRole("radio", { name: "Tasks", checked: true })).toBeTruthy();
    press("g");
    press("w");
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    expect(await screen.findByRole("radio", { name: "Work", checked: true })).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Filter by state" })).toBeTruthy();
    history.pushState(null, "", "/app/health");
    press("g");
    press("a");
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    press("g");
    press("w");
    for (const k of ["n", "i", "u"]) {
      press("g");
      press(k);
      expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    }
    expect(Object.keys(GO_KEYS)).not.toContain("i");
    expect(Object.keys(GO_KEYS)).not.toContain("n");
    press("q");
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
  });

  it("g w opens the Work tab again after the Tasks segment switched back", async () => {
    narrow();
    history.replaceState(null, "", "/app/tasks");
    mount();
    expect(await screen.findByRole("radio", { name: "Tasks", checked: true })).toBeTruthy();
    press("g");
    press("w");
    expect(await screen.findByRole("radio", { name: "Work", checked: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Tasks" }));
    expect(await screen.findByRole("radio", { name: "Tasks", checked: true })).toBeTruthy();
    expect(location.pathname + location.search).toBe("/app/tasks");
    press("g");
    press("w");
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    expect(await screen.findByRole("radio", { name: "Work", checked: true })).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Filter by state" })).toBeTruthy();
  });

  it("⌘K opens the search of pages and loaded items; choosing one goes there; Escape closes", async () => {
    mount();
    await screen.findByText("First spec");
    press("k", { metaKey: true });
    const box = await screen.findByRole("dialog", { name: "Search" });
    expect(box.textContent).toContain("Health");
    expect(box.textContent).toContain("Second spec");
    fireEvent.change(screen.getByPlaceholderText("Search pages and items"), { target: { value: "second" } });
    fireEvent.click(screen.getByRole("option", { name: /Second spec/ }).querySelector("button")!);
    expect(location.pathname).toBe("/app/items/wi_2");
    expect(screen.queryByRole("dialog")).toBeNull();
    press("k", { metaKey: true });
    fireEvent.keyDown(screen.getByPlaceholderText("Search pages and items"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("⌘K finds a merged item that was not loaded, labels it Merged and lists it after open matches", async () => {
    mount();
    await screen.findByText("First spec");
    press("k", { metaKey: true });
    fireEvent.change(await screen.findByPlaceholderText("Search pages and items"), { target: { value: "second" } });
    await waitFor(() => expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2));
    const [open, merged] = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(open.textContent).toBe("Second specItems");
    expect(merged.textContent).toBe("Transfer actor secondMerged");
  });

  it("⌘K lists the Data page with a developer-page label, and no other page with one", async () => {
    mount();
    await screen.findByText("First spec");
    press("k", { metaKey: true });
    const box = await screen.findByRole("dialog", { name: "Search" });
    const data = screen.getAllByRole("option").find((o) => o.textContent?.startsWith("Data"))!;
    expect(data.textContent).toBe("DataDeveloper page");
    expect(box.textContent?.split("Developer page").length).toBe(2);
    // Runners is a Health tab now, not a page of its own.
    expect(screen.getAllByRole("option").some((o) => o.textContent?.startsWith("Runners"))).toBe(false);
  });

  it("? lists every shortcut, Escape closes it", () => {
    mount();
    press("?");
    const box = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(box.textContent).toContain("g a");
    // g a goes to Work, so its row says Work: the Activity page is gone.
    expect(box.textContent).not.toContain("Activity");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("? help: a click inside keeps it open, a click on the backdrop closes it", () => {
    mount();
    press("?");
    const box = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    fireEvent.click(within(box).getByText("Show this list"));
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBe(box);
    // The backdrop is the dialog element itself: the panel's content sits inside it.
    fireEvent.click(box);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("⌘K search: a click in its field keeps it open, a click on the backdrop closes it", async () => {
    mount();
    await screen.findByText("First spec");
    press("k", { metaKey: true });
    const box = await screen.findByRole("dialog", { name: "Search" });
    fireEvent.click(within(box).getByRole("searchbox"));
    expect(screen.getByRole("dialog", { name: "Search" })).toBe(box);
    fireEvent.click(box);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the help's close button closes it, and focus goes back to the sidebar's Shortcuts button that opened it", async () => {
    mount();
    const opener = within(await screen.findByRole("complementary", { name: "Sidebar" })).getByRole("button", { name: "Shortcuts" });
    opener.focus();
    fireEvent.click(opener);
    const box = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(box.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(box).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("the help groups the shortcuts and gives each action one row, its keys at the end", () => {
    mount();
    press("?");
    const box = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(box).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["General", "Navigation", "In the chat’s message box", "Lists", "Tasks page", "Commands"]);
    // g w and g a do the same thing: one Go to Work row with both.
    const work = within(within(box).getByRole("region", { name: "Navigation" })).getAllByRole("listitem");
    expect(work.map((li) => [li.firstElementChild!.textContent, [...li.querySelectorAll("kbd")].map((k) => k.textContent)])).toEqual([
      ["Go to Chat", ["g", "c"]], ["Go to Tasks", ["g", "t"]], ["Go to Calendar", ["g", "e"]], ["Go to Health", ["g", "h"]],
      ["Go to Rules", ["g", "r"]], ["Go to Plugins", ["g", "p"]], ["Go to Settings", ["g", "s"]], ["Go to Work", ["g", "w", "g", "a"]],
    ]);
  });

  it("j and k move the selected row, Enter opens it", async () => {
    mount();
    await screen.findByText("First spec");
    const rows = () => [...document.querySelectorAll("main [data-key]")];
    press("j");
    expect(rows().map((r) => r.getAttribute("data-selected"))).toEqual(["true", null]);
    press("j");
    expect(rows().map((r) => r.getAttribute("data-selected"))).toEqual([null, "true"]);
    press("k");
    expect(rows().map((r) => r.getAttribute("data-selected"))).toEqual(["true", null]);
    press("Enter");
    expect(location.pathname).toBe("/app/items/wi_1");
  });

  describe("none fires inside a field", () => {
    it("⌘K, ?, g-keys, j, k and Enter do nothing", async () => {
      mount();
      await screen.findByText("First spec");
      for (const f of fields()) {
        press("k", { metaKey: true }, f);
        press("?", {}, f);
        press("g", {}, f);
        press("w", {}, f);
        press("j", {}, f);
        press("k", {}, f);
        press("Enter", {}, f);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(location.pathname).toBe("/app/tasks");
        expect(document.querySelector("[data-selected]")).toBeNull();
      }
    });
  });

  it("q focuses the Tasks page's quick-add field when no field has focus, and does nothing elsewhere or in a field", async () => {
    RESPONSES["/api/v1/tasks"] = { today_date: "2026-11-12", today: { overdue: [], due: [] }, upcoming: [], projects: [], csrf_token: "t", can_build: true };
    history.replaceState(null, "", "/app/items");
    mount();
    press("q");
    expect(document.activeElement).toBe(document.body);
    history.pushState(null, "", "/app/tasks");
    dispatchEvent(new PopStateEvent("popstate"));
    const quick = await screen.findByRole("textbox", { name: "Add a task" });
    const other = screen.getByLabelText("field");
    other.focus();
    press("q", {}, other);
    expect(document.activeElement).toBe(other);
    (document.activeElement as HTMLElement).blur();
    press("q");
    expect(document.activeElement).toBe(quick);
    delete RESPONSES["/api/v1/tasks"];
  });

  it("⌘Z on the Tasks page reopens the last task completed there; in a field it keeps the browser's own undo", async () => {
    RESPONSES["/api/v1/tasks"] = {
      today_date: "2026-11-12", today: { overdue: [], due: [] }, upcoming: [],
      projects: [{ list: null, tasks: [{ id: "tk_a", title: "pay rent", list: null, priority: null, due_date: null, due_time: null, recurrence: null, work_item_id: null }] }],
      csrf_token: "t", can_build: true,
    };
    RESPONSES["/api/v1/tasks/done"] = { task_id: "tk_a", completed: true, next_id: null };
    RESPONSES["/api/v1/tasks/reopen"] = { task_id: "tk_a", reopened: true, removed_next: null };
    const reopens = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/v1/tasks/reopen");
    history.pushState(null, "", "/app/tasks");
    mount();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Complete: pay rent" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/v1/tasks/done")).toBe(true));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Complete: pay rent" }).hasAttribute("disabled")).toBe(false));
    for (const f of fields()) {
      expect(press("z", { metaKey: true }, f)).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(reopens()).toHaveLength(0);
    expect(press("z", { metaKey: true })).toBe(false);
    await waitFor(() => expect(reopens()).toHaveLength(1));
    expect(JSON.parse(String((reopens()[0]![1] as RequestInit).body))).toEqual({ id: "tk_a" });
    for (const k of ["/api/v1/tasks", "/api/v1/tasks/done", "/api/v1/tasks/reopen"]) delete RESPONSES[k];
  });

  it("lists ⌘Z in the shortcuts help", async () => {
    mount();
    press("?");
    const box = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(box.textContent).toContain("⌘Z");
    expect(box.textContent).toContain("Undo the last task completed on this page");
  });

  it("lists q in the shortcuts help", async () => {
    mount();
    press("?");
    expect(await screen.findByText("Add a task")).toBeTruthy();
  });

  it("the quick-add submit key (tasks_add_key): Enter alone under enter, ⌘Enter alone under cmd-enter", () => {
    const k = (over = {}) => ({ key: "Enter", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...over });
    expect(isQuickAddSubmit(k(), "enter")).toBe(true);
    expect(isQuickAddSubmit(k({ metaKey: true }), "enter")).toBe(false);
    expect(isQuickAddSubmit(k({ metaKey: true }), "cmd-enter")).toBe(true);
    expect(isQuickAddSubmit(k(), "cmd-enter")).toBe(false);
    for (const over of [{ ctrlKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }, { key: "a" }]) {
      expect(isQuickAddSubmit(k({ metaKey: true, ...over }), "cmd-enter"), JSON.stringify(over)).toBe(false);
      expect(isQuickAddSubmit(k(over), "enter"), JSON.stringify(over)).toBe(false);
    }
  });
});
