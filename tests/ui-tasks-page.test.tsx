// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventRow } from "../web/src/api.js";
import { SLOW, TOKEN, TasksPage, card, chooseMenu, item, menuItems, reset, row, s, show, show2, teardown, view } from "./ui-tasks-fixtures.js";

// dayLabel lives in the groups module; the specifier is one the node type check skips (the page module is loaded the same way).
const GROUPS_MODULE = "../web/src/views/tasks/groups.js";
const { dayLabel } = (await import(/* @vite-ignore */ GROUPS_MODULE)) as { dayLabel: (date: string) => string };

beforeEach(reset);
afterEach(teardown);
// The Tasks page core (design 02-tasks-page, 02-tasks): every task over GET /api/v1/tasks in the groups overdue (in red), today,
// later days by date and no date, paged 20 to a page; Build this posts the task's ID once, a built task links to its item;
// calendar events and a timeline are gone. The other topics are in tests/ui-tasks-*.test.tsx; the shared stub is in tests/ui-tasks-fixtures.ts.

describe("Tasks page", () => {
  it("has no view tabs: no Task view control and no Today, Upcoming or All button", async () => {
    await show();
    expect(screen.queryByRole("group", { name: "Task view" })).toBeNull();
    const names = screen.getAllByRole("button").map((b) => b.textContent);
    for (const name of ["Today", "Upcoming", "All"]) expect(names).not.toContain(name);
  });

  it("lists overdue tasks first, in red, then today's", async () => {
    await show();
    const cards = [...document.querySelectorAll<HTMLElement>("[data-task]")].map((e) => e.dataset.task);
    expect(cards.slice(0, 2)).toEqual(["tk_late", "tk_now"]);
    expect(card("tk_late").hasAttribute("data-overdue")).toBe(true);
    expect(card("tk_late").querySelector("p")!.className).toContain("text-pill-bad-fg");
    expect(card("tk_late").textContent).toContain("Overdue");
    expect(card("tk_now").hasAttribute("data-overdue")).toBe(false);
    expect(card("tk_now").querySelector("p")!.className).not.toContain("text-pill-bad-fg");
  });

  it("shows later days by date and undated tasks under No date; a built task links to its work item", async () => {
    await show();
    expect(within(screen.getByRole("list", { name: dayLabel("2026-11-13") })).getByText("tk_soon")).toBeTruthy();
    expect(card("tk_soon").textContent).toContain("#home");
    expect(screen.getByRole("list", { name: "No date" }).textContent).toContain("tk_inbox");
    // No raw ID on the row: the work's state is the row's badge, before the title; the row carries the ID as data-item-id.
    expect(card("tk_built").textContent).not.toContain("wi_1");
    expect(card("tk_built").querySelector("[data-row-badge] [data-work]")).not.toBeNull();
    expect(card("tk_built").dataset.itemId).toBe("wi_1");
    // An unbuilt task has no work item: data-task only.
    expect(card("tk_soon").hasAttribute("data-item-id")).toBe(false);
    expect(menuItems(card("tk_built"))).not.toContain("Build this");
  });

  it("groups come in the order overdue, today, later days by date, no date, with today on the first page", async () => {
    s.current = view({
      today: { overdue: [row("tk_late", { due_date: "2026-11-10" })], due: [row("tk_now", { due_date: "2026-11-12" })] },
      projects: [{ list: null, tasks: [row("tk_none"), row("tk_far", { due_date: "2026-12-01" }), row("tk_next", { due_date: "2026-11-13" })] }],
    });
    await show();
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent).filter((h) => !h!.startsWith("Timeline"));
    expect(headings).toEqual(["Overdue", `Today, ${dayLabel("2026-11-12")}`, dayLabel("2026-11-13"), dayLabel("2026-12-01"), "No date"]);
    expect([...document.querySelectorAll<HTMLElement>("[data-task]")].map((e) => e.dataset.task)).toEqual(["tk_late", "tk_now", "tk_next", "tk_far", "tk_none"]);
    // Everything fits on the first page: there is no pager.
    expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
  });

  describe("pagination", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => row(`tk_n${String(i).padStart(2, "0")}`, { due_date: "2026-11-20" }));
    const shown = () => [...document.querySelectorAll<HTMLElement>("[data-task]")].map((e) => e.dataset.task);

    it("pages the list: Next shows the following tasks, Previous goes back, and the ends are disabled", async () => {
      s.current = view({ today: { overdue: [], due: [row("tk_now", { due_date: "2026-11-12" })] }, projects: [{ list: null, tasks: many(25) }] });
      await show2();
      const first = shown();
      expect(first[0]).toBe("tk_now");
      expect(first.length).toBeGreaterThan(1);
      const nav = screen.getByRole("navigation", { name: "Pagination" });
      expect(within(nav).getByText("Page 1 of 2")).toBeTruthy();
      expect((within(nav).getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(nav).getByRole("button", { name: "Next" }));
      expect(within(nav).getByText("Page 2 of 2")).toBeTruthy();
      const second = shown();
      expect(second.length).toBeGreaterThan(0);
      expect(second.filter((id) => first.includes(id))).toEqual([]);
      expect(first.length + second.length).toBe(26);
      expect((within(nav).getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(nav).getByRole("button", { name: "Previous" }));
      expect(shown()).toEqual(first);
    });

    it("a group that crosses the page boundary keeps its heading on both pages", async () => {
      s.current = view({ today: { overdue: [], due: [] }, projects: [{ list: null, tasks: many(25) }] });
      await show2();
      const heading = dayLabel("2026-11-20");
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    });
  });

  it("Build this, an unbuilt task's one primary action, posts the task's ID with the token; a refusal shows on the row's second line", async () => {
    await show();
    const build = (id: string) => within(card(id)).getByRole("button", { name: "Build this" });
    expect(build("tk_now").closest("[data-row-action]")).not.toBeNull();
    expect(menuItems(card("tk_now"))).not.toContain("Build this");
    // Its title is plain text: there is no item page to link.
    expect(within(card("tk_now")).queryByRole("link", { name: "tk_now" })).toBeNull();
    fireEvent.click(build("tk_now"));
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(s.posts[0]!.url).toBe("/api/v1/tasks/build");
    expect(new Headers(s.posts[0]!.init.headers).get("x-csrf-token")).toBe(TOKEN);
    expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({ id: "tk_now" });
    await waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toBe("Sent to the factory: tk_now. It will plan it and ask you when it needs you."));
    s.answer = { status: 409, body: { error: "no project is stored yet" } };
    fireEvent.click(build("tk_late"));
    const alert = await within(card("tk_late")).findByRole("alert", undefined, SLOW);
    expect(alert.textContent).toBe("no project is stored yet");
    expect(alert.closest("[data-row-second]")).not.toBeNull();
  });

  it("with no commands actor a row has no menu, so no Build this", async () => {
    s.current = view({ can_build: false });
    await show();
    expect(card("tk_now").querySelector("[data-row-menu]")).toBeNull();
    expect(document.querySelector("[data-task] [aria-haspopup=menu]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Build this" })).toBeNull();
  });

  describe("calendar events leave the Tasks list (design 02-tasks)", () => {
    const ev = (id: string, time: string | null): EventRow => ({ kind: "event", source: "google-calendar", id, title: `event ${id}`, all_day: time === null, time });

    it("the list shows no event row and no stale-sync notice", async () => {
      s.current = view({
        today: { overdue: [], due: [ev("holiday", null), row("tk_call", { due_date: "2026-11-12", due_time: "11:00" })] },
        upcoming: [{ date: "2026-11-13", tasks: [ev("dentist", "08:00"), row("tk_soon", { due_date: "2026-11-13" })] }],
        calendar: [{ source: "google-calendar", synced_at: null, failed: true }],
      });
      render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(TasksPage)));
      await screen.findByText("tk_call", undefined, SLOW);
      expect(document.querySelector("[data-event]")).toBeNull();
      expect(document.querySelector("[data-calendar-stale]")).toBeNull();
      expect(card("tk_call")).not.toBeNull();
      expect(document.body.textContent).not.toContain("event holiday");
    });
  });

  describe("no timeline (design 02-tasks)", () => {
    it("shows no timeline control or slots, and no row is draggable", async () => {
      await show();
      expect(screen.queryByRole("button", { name: /timeline/i })).toBeNull();
      expect(document.querySelector("[data-slot], [data-block]")).toBeNull();
      expect(document.querySelectorAll("[data-task]").length).toBeGreaterThan(0);
      for (const r of document.querySelectorAll("[data-task]")) expect(r.hasAttribute("draggable")).toBe(false);
    });

    it("a timed row shows a duration only when one is stored: no 30 min for a null duration", async () => {
      s.current = view({
        today: { overdue: [], due: [row("tk_call", { due_date: "2026-11-12", due_time: "15:00" }), row("tk_gym", { due_date: "2026-11-12", due_time: "18:00", duration_minutes: 90 })] },
      });
      await show2();
      expect(card("tk_call").textContent).not.toContain("min");
      expect(card("tk_gym").textContent).toContain("90 min");
    });
  });

  describe("polish (UI review)", () => {
    const BUILD = "Build this sends a task to the factory.";
    const ev = (id: string): EventRow => ({ kind: "event", source: "google-calendar", id, title: `event ${id}`, all_day: true, time: null });

    it("the page stacks the project tabs, Needs you, Quick add, then the list, with no mb-/mt- on Quick add or Needs you", async () => {
      s.items = [item("wi_x", { title: "Approve the spec", item_phase: "needs_approval" })];
      await show();
      const factory = await screen.findByRole("region", { name: "Needs you" }, SLOW);
      const picker = screen.getByRole("tablist", { name: "Project" });
      expect(screen.queryByRole("combobox")).toBeNull();
      const form = screen.getByLabelText("Add a task").closest("form")!;
      const view = screen.getByRole("region", { name: "Open tasks" });
      const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      expect(follows(picker, factory) && follows(factory, form) && follows(form, view)).toBe(true);
      expect(form.className).not.toMatch(/\bm[bt]-/);
      expect(factory.parentElement!.className).not.toMatch(/\bm[bt]-/);
      // The count shows with a word or not at all: never a bare number.
      // The Card's title row (its count) is a span straight under one of its divs.
      expect([...view.querySelectorAll(":scope > div > span")].map((x) => x.textContent)).not.toContainEqual(expect.stringMatching(/^\d+$/));
    });

    it("an empty list says so with no count, and its one button puts the cursor in the field above and adds nothing", async () => {
      s.current = view({ today: { overdue: [], due: [] }, upcoming: [], projects: [] });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(createElement(QueryClientProvider, { client }, createElement(TasksPage)));
      const message = await screen.findByText("No open tasks", {}, SLOW);
      const empty = within(message.parentElement!);
      expect(empty.getAllByRole("button")).toHaveLength(1);
      fireEvent.click(empty.getByRole("button", { name: "Add a task" }));
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Add a task" }));
      expect(document.querySelector("dialog")).toBeNull();
      expect(screen.queryByRole("button", { name: /Add one above/ })).toBeNull();
    });

    it("shows the Build line only when the list holds a task and can_build is true", async () => {
      await show();
      expect(document.body.textContent).toContain(BUILD);
      cleanup();
      s.current = view({ can_build: false });
      await show();
      expect(document.body.textContent).not.toContain(BUILD);
      cleanup();
      s.current = view({ today: { overdue: [], due: [ev("e1")] }, projects: [] });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(createElement(QueryClientProvider, { client }, createElement(TasksPage)));
      await screen.findByText("No open tasks", {}, SLOW);
      expect(document.body.textContent).not.toContain(BUILD);
    });

    it("hides the Build line while loading", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(createElement(QueryClientProvider, { client }, createElement(TasksPage)));
      expect(document.body.textContent).not.toContain(BUILD);
      await screen.findByRole("list", { name: "Overdue" }, SLOW);
      expect(document.body.textContent).toContain(BUILD);
    });

    it("the overdue label is a Badge", async () => {
      s.current = view({ today: { overdue: [row("tk_late", { due_date: "2026-11-10" })], due: [] } });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(createElement(QueryClientProvider, { client }, createElement(TasksPage)));
      await screen.findByRole("list", { name: "Overdue" }, SLOW);
      const overdue = within(card("tk_late")).getByText("Overdue");
      expect(overdue.className).toContain("rounded-pill");
      expect(overdue.getAttribute("data-level")).toBe("stuck");
    });
  });

  describe("sub-tasks stay with their parent (design 02-tasks-page)", () => {
    const ids = (list: string) => [...screen.getByRole("list", { name: list }).querySelectorAll<HTMLElement>("[data-task]")].map((e) => e.dataset.task);
    const parentDay = "2026-11-20";

    it("an undated open sub-task shows right under its parent in the parent's date group, not under No date", async () => {
      s.current = view({
        today: { overdue: [], due: [] },
        projects: [{ list: null, tasks: [row("tk_p", { due_date: parentDay }), row("tk_s", { parent_task_id: "tk_p" }), row("tk_free")] }],
      });
      await show2();
      expect(ids(dayLabel(parentDay))).toEqual(["tk_p", "tk_s"]);
      expect(card("tk_s").hasAttribute("data-sub")).toBe(true);
      expect(ids("No date")).toEqual(["tk_free"]);
    });

    it("a sub-task with its own due date shows under its parent's date group, not its own date's", async () => {
      s.current = view({
        today: { overdue: [], due: [row("tk_s", { due_date: "2026-11-12", parent_task_id: "tk_p" })] },
        projects: [{ list: null, tasks: [row("tk_s", { due_date: "2026-11-12", parent_task_id: "tk_p" }), row("tk_p", { due_date: parentDay }), row("tk_x", { due_date: "2026-11-12" })] }],
      });
      await show2();
      expect(ids(dayLabel(parentDay))).toEqual(["tk_p", "tk_s"]);
      expect(ids(`Today, ${dayLabel("2026-11-12")}`)).toEqual(["tk_x"]);
    });

    it("a sub-task whose parent is not in the list stays in its own date group, unindented", async () => {
      s.current = view({
        today: { overdue: [], due: [] },
        projects: [{ list: null, tasks: [row("tk_s", { due_date: "2026-11-13", parent_task_id: "tk_gone" })] }],
      });
      await show2();
      expect(ids(dayLabel("2026-11-13"))).toEqual(["tk_s"]);
      expect(card("tk_s").hasAttribute("data-sub")).toBe(false);
    });
  });

  describe("delete checks for open sub-tasks before it asks (design 02-tasks-page)", () => {
    const openDelete = async (id: string) => {
      card(id).focus();
      fireEvent.keyDown(card(id), { key: "Delete" });
      return within(await waitFor(() => document.querySelector<HTMLElement>("[data-dialog]")!));
    };
    const posted = () => s.posts.filter((p) => p.url === "/api/v1/tasks/delete").map((p) => JSON.parse(String(p.init.body)));

    it("for a parent with open sub-tasks it says how many and its confirm, Delete with sub-tasks, posts with_sub_tasks", async () => {
      s.current = view({
        today: { overdue: [], due: [] },
        projects: [{ list: null, tasks: [row("tk_p", { due_date: "2026-11-20", open_sub_tasks: 2 }), row("tk_s1", { parent_task_id: "tk_p" }), row("tk_s2", { parent_task_id: "tk_p" })] }],
      });
      s.answer = { status: 200, body: { task_id: "tk_p", deleted_sub_tasks: ["tk_s1", "tk_s2"] } };
      await show2();
      const d = await openDelete("tk_p");
      expect(document.querySelector("[data-open-sub-tasks]")!.textContent).toContain("2 open sub-tasks");
      expect(document.querySelector("[data-dialog-consequence]")!.textContent).toBe("The task leaves every view. This cannot be undone.");
      expect(d.queryByRole("button", { name: "Delete" })).toBeNull();
      fireEvent.click(d.getByRole("button", { name: "Delete with sub-tasks" }));
      await waitFor(() => expect(posted()).toEqual([{ id: "tk_p", with_sub_tasks: true }]));
    });

    it("for a task with no open sub-tasks it is the plain Delete confirm, posting { id }", async () => {
      s.current = view({ today: { overdue: [], due: [] }, projects: [{ list: null, tasks: [row("tk_p", { due_date: "2026-11-20", open_sub_tasks: 0 })] }] });
      s.answer = { status: 200, body: { task_id: "tk_p", deleted_sub_tasks: [] } };
      await show2();
      const d = await openDelete("tk_p");
      expect(document.querySelector("[data-open-sub-tasks]")).toBeNull();
      expect(d.queryByRole("button", { name: "Delete with sub-tasks" })).toBeNull();
      fireEvent.click(d.getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(posted()).toEqual([{ id: "tk_p" }]));
    });
  });
});

describe("the description dialog (design 02-tasks and 09-dashboard-tasks)", () => {
  // The title is plain text on an unbuilt task (design 09-dashboard-tasks, one ItemRow): Description is in the ⋯ menu.
  const open = (id: string) => chooseMenu(card(id), "Description");
  const dialog = () => document.querySelector<HTMLDialogElement>("dialog[data-dialog]");

  it("Description in the menu opens a dialog with the stored description in a textarea, outside the row, so the row keeps its children", async () => {
    s.current = view({ today: { overdue: [row("tk_late", { due_date: "2026-11-10", body: "the old notes" })], due: [] } });
    await show();
    const before = card("tk_late").innerHTML;
    open("tk_late");
    const d = dialog()!;
    expect(d).not.toBeNull();
    expect(card("tk_late").contains(d)).toBe(false);
    expect(card("tk_late").innerHTML).toBe(before);
    expect((within(d).getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value).toBe("the old notes");
    expect(within(d).getByRole("button", { name: "Save" })).toBeTruthy();
    expect(within(d).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(d.textContent).toContain("Build this sends the title and this description");
  });

  it("Save posts { id, body } with the token and closes the dialog", async () => {
    await show();
    open("tk_late");
    fireEvent.change(within(dialog()!).getByRole("textbox", { name: "Description" }), { target: { value: "call before noon" } });
    fireEvent.click(within(dialog()!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(s.posts[0]!.url).toBe("/api/v1/tasks/body");
    expect(new Headers(s.posts[0]!.init.headers).get("x-csrf-token")).toBe(TOKEN);
    expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({ id: "tk_late", body: "call before noon" });
    await waitFor(() => expect(dialog()).toBeNull(), SLOW);
  });

  it("a refusal stays in the dialog with its reason", async () => {
    await show();
    s.answer = { status: 409, body: { error: "the task is done: a done task's description cannot be edited" } };
    open("tk_late");
    fireEvent.click(within(dialog()!).getByRole("button", { name: "Save" }));
    expect((await within(dialog()!).findByRole("alert", undefined, SLOW)).textContent).toContain("a done task's description");
  });

  it("Cancel closes it and posts nothing", async () => {
    await show();
    open("tk_late");
    fireEvent.change(within(dialog()!).getByRole("textbox", { name: "Description" }), { target: { value: "not saved" } });
    fireEvent.click(within(dialog()!).getByRole("button", { name: "Cancel" }));
    expect(dialog()).toBeNull();
    expect(s.posts).toEqual([]);
  });

  // Owner feedback 2026-11-20: a built task's title goes to its work item's page; the description is in its menu.
  it("a built task's title links to its work item's page, and Description in its menu opens the dialog, which says the work item keeps the text it was built with", async () => {
    await show();
    const link = within(card("tk_built")).getByRole("link", { name: "tk_built" });
    expect(link.getAttribute("href")).toBe("/app/items/wi_1");
    chooseMenu(card("tk_built"), "Description");
    const d = dialog()!;
    expect(d.textContent).toContain("Already sent to the factory. The factory keeps the text it was sent with; a change here only changes your task.");
    expect(within(d).getByRole("link", { name: "Open the build" }).getAttribute("href")).toBe("/app/items/wi_1");
    expect(d.querySelector("[data-ids]")!.textContent).toContain("wi_1");
    expect(d.textContent!.replace(d.querySelector("[data-ids]")!.textContent!, "")).not.toContain("wi_1");
  });

  it("with no commands actor the title is plain text and the row has no menu", async () => {
    s.current = view({ csrf_token: null, can_build: false });
    await show();
    expect(within(card("tk_late")).getByText("tk_late").tagName).toBe("P");
    expect(within(card("tk_late")).queryByRole("button")).toBeNull();
  });
});

// A built task's Work row says a queued run and a pressed Merge as their own states (design 09-dashboard-item-commands):
// a queued triage is never Running, and a Merge under way reads the server's pending-request label with no Merge button.
describe("a built task's Work row: queued and pending states", () => {
  const run = (kind: string) => ({ kind, status: "queued", attempt: 1, worker_id: null, started_at: null, position: 1 });
  const state = async (text: string) => within(card("tk_built")).findByText(text, {}, SLOW);

  it("a queued triage run reads the state table's Queued, never Running", async () => {
    s.items = [item("wi_1", { item_phase: "queued", blocked_on: "none", stage: "NEW", run: run("triage") })];
    await show();
    expect((await state("Queued")).getAttribute("data-status")).toBe("queued");
    expect(within(card("tk_built")).queryByText("Running")).toBeNull();
  });

  it("a queued implement run, or an approved one the controller has not queued yet, reads Queued", async () => {
    s.items = [item("wi_1", { item_phase: "queued", blocked_on: "none", stage: "RUNNING", run: null, kind: "implement" })];
    await show();
    expect(await state("Queued")).toBeTruthy();
    expect(within(card("tk_built")).queryByText("Running")).toBeNull();
  });

  for (const reason of ["Merge queued (position 2)", "Checking build"]) {
    it(`a Merge under way reads "${reason}" and hides the Merge button`, async () => {
      s.items = [item("wi_1", { item_phase: "queued", blocked_on: "human", blocked_reason: "merge_pending", merge: { enabled: false, reason } })];
      await show();
      expect(await state(reason)).toBeTruthy();
      expect(within(card("tk_built")).queryByRole("button", { name: "Merge" })).toBeNull();
      expect(within(card("tk_built")).queryByText("Ready to merge")).toBeNull();
    });
  }
});

// A row is an ItemRow (design 09-dashboard-tasks): the checkbox, then one line in the row order, the state badge, the
// title (cut with an ellipsis, the full title on hover), the due time as why, the list as project and the other
// details, then the menu. A second line only for an error.
describe("a task row's layout", () => {
  it("puts the checkbox first, then the truncated title, the badge, the due time and the list, in the comfortable variant", async () => {
    await show();
    const title = card("tk_built").querySelector<HTMLElement>("a[title]")!;
    expect(title.getAttribute("title")).toBe("tk_built");
    expect(title.className).toContain("truncate");
    const line = title.parentElement!;
    expect(line.firstElementChild).toBe(title);
    expect(line.children[1]!.hasAttribute("data-row-badge")).toBe(true);
    expect(card("tk_built").dataset.itemRow).toBe("comfortable");
    const soon = card("tk_soon");
    expect(soon.querySelector("[role=checkbox], input[type=checkbox]")!.compareDocumentPosition(soon.querySelector("[data-row-title]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(soon.querySelector("[data-row-project]")!.textContent).toBe("#home");
    // Its group's heading names its due day, so the why slot shows no date (dueText).
    expect(soon.textContent).not.toContain("2026-11-13");
    expect(soon.querySelector("[data-row-second]")).toBeNull();
  });
});
