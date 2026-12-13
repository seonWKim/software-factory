// @vitest-environment jsdom
// Dashboard shell tests: one queued count, app pages and unreviewed merges. Shared setup is in ui-shell-fixtures.tsx.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { redirectFor, routeFor } from "../web/src/pages.js";
import { API } from "../web/src/api.js";
import { VIEW_KEY } from "../web/src/views/tree.js";
import { AT, overview, items, runs, queue, state, installShellFixtures, mount } from "./ui-shell-fixtures.js";

installShellFixtures();

describe("one queued count", () => {
  it("Work's Queued filter tab and overview.queued are the same number of queued runs", async () => {
    history.replaceState(null, "", "/app/items");
    mount();
    const filters = await screen.findByRole("tablist", { name: "Filter by state" });
    // Queued is a state of the Active group: its tab is in the second row once Active is chosen.
    fireEvent.click(await within(filters).findByRole("tab", { name: /^Active/ }));
    const states = await screen.findByRole("tablist", { name: "Filter Active by state" });
    expect(await within(states).findByRole("tab", { name: `Queued ${queue.queue.length}` })).toBeTruthy();
    expect(queue.queue.length).toBe(overview.queued);
  });

  it("/app/queue redirects to the Work tab with the Queued filter pressed, showing the queued runs", async () => {
    history.replaceState(null, "", "/app/queue");
    mount();
    await vi.waitFor(() => expect(location.pathname + location.search).toBe("/app/tasks?tab=work&state=queued"));
    const filters = screen.getByRole("tablist", { name: "Filter by state" });
    expect(within(filters).getByRole("tab", { name: /^Active/ }).getAttribute("aria-selected")).toBe("true");
    const states = screen.getByRole("tablist", { name: "Filter Active by state" });
    expect(within(states).getByRole("tab", { name: /^Queued/ }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("table", { name: "Queued runs" })).toBeTruthy();
  });

  it("an unknown state value leaves no filter pressed", async () => {
    history.replaceState(null, "", "/app/items?state=nonsense");
    mount();
    const filters = await screen.findByRole("tablist", { name: "Filter by state" });
    expect(within(filters).getByRole("tab", { name: /^All/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("the Queued filter lists the runs in the server's order with their start times", async () => {
    const saved = queue.queue.slice() as unknown[];
    const later = "2099-01-01T00:00:00.000Z";
    queue.queue.splice(0, queue.queue.length,
      { position: 1, id: "run_a", kind: "implement", work_item_id: "wi_3", attempt: 0, created_at: AT, not_before: AT } as never,
      { position: 2, id: "run_c", kind: "implement", work_item_id: "wi_1", attempt: 1, created_at: AT, not_before: later } as never);
    try {
      history.replaceState(null, "", "/app/items?state=queued");
      mount();
      const table = await screen.findByRole("table", { name: "Queued runs" });
      const rows = [...table.querySelectorAll("tbody tr")];
      expect(rows.map((r) => r.getAttribute("data-key"))).toEqual(["run_a", "run_c"]);
      expect(rows.map((r) => r.querySelector("td")?.textContent)).toEqual(["1", "2"]);
      expect(within(rows[0] as HTMLElement).getByText("now")).toBeTruthy();
      expect(rows[1]!.textContent).toMatch(/in \d/);
    } finally {
      queue.queue.splice(0, queue.queue.length, ...(saved as typeof queue.queue));
    }
  });
});


describe("app pages", () => {
  it("/app/tasks opens the Tasks page with what needs you in its section; Work shows what runs", async () => {
    history.replaceState(null, "", "/app/tasks");
    mount();
    // An update in progress is no page banner and there is no header status.
    expect(await screen.findByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
    expect(screen.queryByTestId("factory-status")).toBeNull();
    expect(screen.queryByTestId("factory-banner")).toBeNull();
    expect(location.pathname).toBe("/app/tasks");
    const needs = await screen.findByRole("region", { name: "Needs you" });
    expect(within(needs).getByText("Spec waiting")).toBeTruthy();
    expect(within(needs).queryByText("Being built")).toBeNull();
    expect(screen.queryByRole("table", { name: "Running now" })).toBeNull();
    cleanup();
    history.replaceState(null, "", "/app/tasks?tab=work");
    mount();
    expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
    await screen.findByRole("radio", { name: "List" });
    expect(screen.queryByRole("table", { name: "Running now" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Last 24 hours" })).toBeNull();
  });

  it("the sidebar leads with Chat (owner 2026-11-27: \"Chat should be the first menu\") and its System block holds only Health; Work, Activity, Failures, Spend, Runners and Data are not among them", () => {
    mount();
    const side = screen.getByRole("complementary", { name: "Sidebar" });
    const links = [...side.querySelectorAll("a")].filter((a) => a.getAttribute("href")?.startsWith("/app/") && a.getAttribute("href") !== "/app/");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Chat", "/app/chat"], ["Tasks", "/app/tasks"], ["Calendar", "/app/calendar"], ["Health", "/app/health"],
      ["Rules", "/app/rules"], ["Plugins", "/app/plugins"], ["Settings", "/app/settings"],
    ]);
    for (const gone of ["Work", "Activity", "Failures", "Spend", "Runners", "Data"]) expect(within(side).queryByRole("link", { name: gone })).toBeNull();
    expect(side.querySelector('a[href^="/app/items"]')).toBeNull();
  });

  it("the bottom block lists Rules, Plugins and Settings under no visible title, below Health, with dividers between the blocks", () => {
    mount();
    const tasks = screen.getByRole("navigation", { name: "Tasks" });
    const system = screen.getByRole("navigation", { name: "System" });
    const setup = screen.getByRole("navigation", { name: "Setup" });
    expect([...setup.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/app/rules", "/app/plugins", "/app/settings"]);
    expect(setup.hasAttribute("aria-labelledby")).toBe(false);
    expect(setup.querySelector("p")).toBeNull();
    expect(tasks.compareDocumentPosition(system) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(system.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll("aside .bg-border")).toHaveLength(2);
    expect(setup.closest("aside > div")!.className.split(" ")).toContain("mt-auto");
    for (const name of ["Rules", "Plugins"]) {
      expect(within(setup).getByRole("link", { name })).toBeTruthy();
      expect(within(system).queryByRole("link", { name })).toBeNull();
    }
  });

  it("the sidebar has no Routines entry, and an old /app/routines link lands on the Calendar page's Schedules tab", async () => {
    // The Routines page was removed (design 09-dashboard-routines): routines become Check a page schedules.
    mount();
    const side = screen.getByRole("complementary", { name: "Sidebar" });
    expect(within(side).queryByRole("link", { name: "Routines" })).toBeNull();
    expect(side.querySelector('a[href^="/app/routines"]')).toBeNull();
    cleanup();
    expect(redirectFor("/app/routines")).toBe("/app/calendar?tab=schedules");
    expect(redirectFor("/app/schedules")).toBe("/app/calendar?tab=schedules");
    history.replaceState(null, "", "/app/routines");
    mount();
    await vi.waitFor(() => expect(location.pathname + location.search).toBe("/app/calendar?tab=schedules"));
    expect(await screen.findByRole("heading", { level: 1, name: "Calendar" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Schedules" }).getAttribute("aria-checked")).toBe("true");
    expect(within(side).queryByRole("link", { name: "Schedules" })).toBeNull();
  });

  it("/app/suggestions redirects to the Suggestions tab of Plugins and keeps its query; Suggestions is not in the sidebar", () => {
    expect(redirectFor("/app/suggestions")).toBe("/app/plugins?tab=suggestions");
    expect(redirectFor("/app/suggestions", "?x=1")).toBe("/app/plugins?tab=suggestions&x=1");
  });

  it("/app/workers redirects to Health's Runs tab and keeps its query; Workers is not in the sidebar; /app/users is not an old path", async () => {
    expect(redirectFor("/app/workers")).toBe("/app/health?tab=runs");
    expect(redirectFor("/app/workers", "?x=1")).toBe("/app/health?tab=runs&x=1");
    expect(redirectFor("/app/users")).toBeNull();
    history.replaceState(null, "", "/app/workers");
    mount();
    await vi.waitFor(() => expect(location.pathname + location.search).toBe("/app/health?tab=runs"));
    expect(within(screen.getByRole("complementary", { name: "Sidebar" })).queryByRole("link", { name: "Workers" })).toBeNull();
  });

  it("/app/spend, /app/failures and /app/runners redirect to their Health tab, keeping the query; /app/queue still does", async () => {
    expect(redirectFor("/app/spend")).toBe("/app/health?tab=spend");
    expect(redirectFor("/app/failures")).toBe("/app/health?tab=failures");
    expect(redirectFor("/app/failures", "?window=7d")).toBe("/app/health?tab=failures&window=7d");
    expect(redirectFor("/app/runners")).toBe("/app/health?tab=runners");
    expect(redirectFor("/app/queue")).toBe("/app/tasks?tab=work&state=queued");
    for (const [from, to] of [
      ["/app/spend", "/app/health?tab=spend"],
      ["/app/failures?window=7d", "/app/health?tab=failures&window=7d"],
      ["/app/runners", "/app/health?tab=runners"],
    ] as const) {
      history.replaceState(null, "", from);
      mount();
      await vi.waitFor(() => expect(location.pathname + location.search + location.hash).toBe(to));
      cleanup();
    }
  });

  it("Health draws Spend and Failures only in their tabs, as level-2 headings under its one h1; Tasks has one h1 on its Work tab", async () => {
    history.replaceState(null, "", "/app/health");
    mount();
    await screen.findByText("push access denied");
    // The Overview tab: neither section draws below the tabs, and the Failures window switch is not shown.
    expect(screen.queryByRole("heading", { level: 2, name: "Spend" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Failures" })).toBeNull();
    expect(document.querySelector("[data-failures-window]")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Cost" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Spend" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Failures" })).toBeNull();
    // Runs holds Runners, Failures (its window switch in the toolbar) and Host sleeps, in that order.
    fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Failures" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Host sleeps" })).toBeTruthy();
    expect([...document.querySelectorAll("[data-health-section]")].map((e) => e.getAttribute("data-health-section"))).toEqual(["runners", "timeline", "graph", "failures", "sleeps"]);
    expect(document.querySelector("[data-failures-window]")).not.toBeNull();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    cleanup();
    history.replaceState(null, "", "/app/tasks?tab=work");
    mount();
    expect(await screen.findByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
    await screen.findByRole("radio", { name: "List" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("every sidebar page has exactly one h1, its menu name, from its own PageHeader", async () => {
    const names: Record<string, string> = { "": "Chat", tasks: "Tasks", "tasks?tab=work": "Tasks", calendar: "Calendar", chat: "Chat", health: "Health", rules: "Rules", data: "Data", settings: "Settings" };
    for (const [path, name] of Object.entries(names)) {
      history.replaceState(null, "", `/app/${path}`);
      mount();
      await screen.findByRole("heading", { level: 1, name });
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      cleanup();
    }
  });

  it("the Tasks and Work tabs each say in the page header what they are for", async () => {
    for (const [path, name, text] of [["tasks", "Tasks", "Tasks = what I plan and what needs me"], ["tasks?tab=work", "Tasks", "Work = what the factory is doing"]] as const) {
      history.replaceState(null, "", `/app/${path}`);
      mount();
      const h1 = await screen.findByRole("heading", { level: 1, name });
      expect(h1.closest("header")!.textContent).toContain(text);
      cleanup();
    }
  });

  it("every page's h1 is in the page title type, and every h2 is the title of a Card (Health's Spend and Failures too) or the Calendar's period in its toolbar", async () => {
    const names: Record<string, string> = { tasks: "Tasks", "tasks?tab=work": "Tasks", calendar: "Calendar", "health?tab=runners": "Health", "health?tab=failures": "Health", rules: "Rules", plugins: "Plugins", data: "Data", settings: "Settings" };
    // The one exception: the Calendar's period heading sits in its toolbar line (09-dashboard-tasks-calendar).
    const outside = () => screen.queryAllByRole("heading", { level: 2 }).filter((h) => !h.closest("section.rounded-card.bg-surface, [data-calendar-toolbar]")).map((h) => h.textContent);
    for (const [path, name] of Object.entries(names)) {
      history.replaceState(null, "", `/app/${path}`);
      mount();
      expect((await screen.findByRole("heading", { level: 1, name })).className).toContain("text-xl font-semibold");
      if (path === "health?tab=failures") await screen.findByRole("heading", { level: 2, name: "Failures" });
      if (path === "health?tab=runners") await screen.findByRole("heading", { level: 2, name: "Worker processes" });
      expect(outside(), path).toEqual([]);
      cleanup();
    }
  });

  it("an item link opens its page: runs with their error, the timeline, and a way back", async () => {
    history.replaceState(null, "", "/app/tasks");
    mount();
    fireEvent.click(await screen.findByText("Spec waiting"));
    expect(location.pathname).toBe("/app/items/wi_1");
    const runs = await screen.findByRole("table", { name: "Runs" });
    // One error line in words; the code and the full text sit behind Details.
    expect(within(runs).getByText("A git command failed")).toBeTruthy();
    expect(runs.querySelector("[data-raw]")?.textContent).toContain("git merge: boom");
    expect(screen.getByText("Created by a person")).toBeTruthy();
    // The breadcrumb back to the list, the Tasks page's Work tab (the sidebar's Tasks entry is the current page).
    fireEvent.click(screen.getByRole("link", { name: "Work", current: false }));
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    expect((await screen.findByRole("navigation", { name: "Tasks sections" })).querySelector("[aria-current]")!.textContent).toBe("Work");
  });

  it("the Work tab, in the List view, filters by state through the API's state parameter, with no Needs you filter (the Tasks tab lists those)", async () => {
    localStorage.setItem(VIEW_KEY, "list");
    history.replaceState(null, "", "/app/tasks?tab=work&state=running");
    mount();
    await screen.findByRole("table", { name: "Work items" });
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(state.fetched).toContain("/api/v1/items?state=running");
    const filters = screen.getByRole("tablist", { name: "Filter by state" });
    expect(within(filters).queryByRole("tab", { name: /^Needs you/ })).toBeNull();
    fireEvent.click(within(filters).getByRole("tab", { name: /^All/ }));
    expect(within(filters).queryByRole("tab", { name: /^Needs you/ })).toBeNull();
    cleanup();
    // An older Needs you filter link is no filter.
    history.replaceState(null, "", "/app/tasks?tab=work&state=needs");
    mount();
    const again = await screen.findByRole("tablist", { name: "Filter by state" });
    expect(within(again).getByRole("tab", { name: /^All/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("Health tabs: Overview by default, five tabs, counts only for what waits on the owner, a failing check marks Overview, an unknown tab selects Overview, a click keeps the history length", async () => {
    history.replaceState(null, "", "/app/health?tab=nonsense");
    mount();
    await screen.findByText("push access denied");
    const tabs = screen.getAllByRole("tab");
    // One failing check (the ok one is not counted) and two unreviewed merges; Runs and Cost carry no count.
    expect(tabs.map((x) => x.textContent)).toEqual(["Overview (1) ⚠ failing", "Runs", "Cost", "Review (2)", "Activity"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    const length = history.length;
    fireEvent.click(tabs[1]!);
    expect(location.search).toBe("?tab=runs");
    expect(history.length).toBe(length);
    expect(await screen.findByText("No host sleep recorded.")).toBeTruthy();
  });

  it("an old Health tab link opens the tab that now holds it and scrolls to that section; the first section of a tab needs no scroll", async () => {
    const scrolled: string[] = [];
    // jsdom has no scrolling: record which element the page asked to scroll into view.
    const proto = HTMLElement.prototype as { scrollIntoView?: unknown };
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.id);
    };
    try {
      const opens: [string, string, string | null][] = [
        ["sleeps", "Runs", "health-sleeps"], ["failures", "Runs", "health-failures"], ["runners", "Runs", null],
        ["spend", "Cost", null], ["efficiency", "Cost", "health-efficiency"], ["merges", "Review", null], ["checks", "Overview", null],
      ];
      for (const [old, tab, anchor] of opens) {
        scrolled.length = 0;
        history.replaceState(null, "", `/app/health?tab=${old}`);
        mount();
        await screen.findByRole("tablist", { name: "Health sections" });
        expect(screen.getByRole("tab", { selected: true }).textContent, old).toContain(tab);
        await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
        expect(document.getElementById(`health-${old}`), old).not.toBeNull();
        expect(scrolled, old).toEqual(anchor ? [anchor] : []);
        cleanup();
      }
    } finally {
      proto.scrollIntoView = before;
    }
  });

  it("health lists failing checks first", async () => {
    history.replaceState(null, "", "/app/health");
    mount();
    await screen.findByText("push access denied");
    const texts = [...document.querySelectorAll("main li")].map((li) => li.textContent);
    expect(texts[0]).toContain("push access denied");
  });
});

describe("Work as a tab of Tasks", () => {
  const read = (url: string) => url.split("?")[0];

  it("the Tasks page opens on its Tasks tab, with a Tasks | Work switch before the project tabs where there is no second column; Work is ?tab=work and switching back drops it", async () => {
    vi.stubGlobal("innerWidth", 819);
    history.replaceState(null, "", "/app/tasks");
    mount();
    const page = await screen.findByRole("radiogroup", { name: "Page" });
    expect(within(page).getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")])).toEqual([["Tasks", "true"], ["Work", "false"]]);
    const projects = await screen.findByRole("tablist", { name: "Project" });
    expect(page.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Filter by state" })).toBeNull();
    fireEvent.click(within(page).getByRole("radio", { name: "Work" }));
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    // The Work tab keeps its state filters, the Coordinator card and Show system items; the project tabs are the Tasks tab's only.
    const filters = await screen.findByRole("tablist", { name: "Filter by state" });
    expect(screen.getByRole("radiogroup", { name: "Page" }).compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByRole("region", { name: "Coordinator" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show system items" })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Project" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Tasks" }).closest("header")!.textContent).toContain("Work = what the factory is doing");
    // The sidebar's one entry for both is Tasks, marked current on the Work tab too.
    expect(within(screen.getByRole("navigation", { name: "Tasks" })).getByRole("link", { name: /^Tasks/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("radio", { name: "Tasks" }));
    expect(location.pathname + location.search).toBe("/app/tasks");
    expect(await screen.findByRole("tablist", { name: "Project" })).toBeTruthy();
  });

  it("the two tabs read the declared tasks and items capabilities, and nothing else new", async () => {
    history.replaceState(null, "", "/app/tasks");
    mount();
    await screen.findByRole("tablist", { name: "Project" });
    await vi.waitFor(() => expect(state.fetched.map(read)).toContain(API.tasks));
    cleanup();
    state.fetched.length = 0;
    history.replaceState(null, "", "/app/tasks?tab=work");
    mount();
    await screen.findByRole("tablist", { name: "Filter by state" });
    await vi.waitFor(() => expect(state.fetched.map(read)).toContain(API.items));
    expect(state.fetched.map(read)).not.toContain(API.tasks);
    expect(state.fetched.every((u) => u.startsWith("/api/v1/"))).toBe(true);
  });

  it("/app/items redirects to the Work tab keeping its query; /app/items/<id> is still the item page", async () => {
    expect(redirectFor("/app/items")).toBe("/app/tasks?tab=work");
    expect(redirectFor("/app/items/", "?ids=wi_1,wi_3")).toBe("/app/tasks?tab=work&ids=wi_1,wi_3");
    expect(redirectFor("/app/items/wi_1")).toBeNull();
    expect(routeFor("/app/items/wi_1")).toEqual({ page: expect.objectContaining({ path: "tasks" }), itemId: "wi_1" });
    history.replaceState(null, "", "/app/items?ids=wi_1");
    mount();
    await vi.waitFor(() => expect(location.pathname + location.search).toBe("/app/tasks?tab=work&ids=wi_1"));
    expect(await screen.findByText("Showing 1 items from Failures.")).toBeTruthy();
    expect(within(screen.getByRole("navigation", { name: "Tasks sections" })).getByRole("link", { name: "Work" }).getAttribute("aria-current")).toBe("page");
    cleanup();
    history.replaceState(null, "", "/app/items/wi_1");
    mount();
    expect(await screen.findByRole("table", { name: "Runs" })).toBeTruthy();
    expect(location.pathname).toBe("/app/items/wi_1");
  });
});

describe("unreviewed merges", () => {
  it("Work no longer shows the unreviewed-merges line; Health does", async () => {
    history.replaceState(null, "", "/app/items");
    mount();
    await screen.findByRole("radio", { name: "List" });
    expect(screen.queryByTestId("unreviewed-merges-line")).toBeNull();
  });

  it("Health lists them in a table: PR (linked only with a URL), merged by, short sha, when", async () => {
    history.replaceState(null, "", "/app/health?tab=review");
    mount();
    const t = await screen.findByRole("table", { name: "Merged without review" });
    expect([...t.querySelectorAll("th")].map((h) => h.textContent)).toEqual(["PR", "Merged by", "Merge commit", "When"]);
    const rows = [...t.querySelectorAll("tbody tr")] as HTMLElement[];
    expect(rows.map((r) => r.children[0]!.textContent)).toEqual(["#9", "#8"]);
    expect(rows[0]!.querySelector("a")!.getAttribute("href")).toBe("https://github.com/o/r/pull/9");
    expect(rows[1]!.querySelector("a")).toBeNull();
    // A person shows as plain text ("a person"; "you" for the viewer), the ID as the cell's tooltip: no disclosure, no Copy button.
    const by = rows[0]!.children[1]!;
    expect(by.textContent).toBe("a person");
    expect(by.querySelector("[title]")!.getAttribute("title")).toBe("github:7");
    expect(by.querySelector("details, button")).toBeNull();
    expect(rows[0]!.children[2]!.textContent).toBe("abcdef1");
  });
});
