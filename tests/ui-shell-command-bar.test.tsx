// @vitest-environment jsdom
// @ts-nocheck -- same reason as tests/data-page.test.tsx: tsconfig.test.json has no DOM and no JSX.
// The top bar (design 09-dashboard-top-bar): projects, Search or run and the figures; and Search or run's commands
// (design 09-dashboard-search). No live server: fetch is the shell fixtures' stub.

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../src/api/capabilities/commands.js";
import { PAUSES } from "../src/api/capabilities/pauses.js";
import { TASKS } from "../src/api/capabilities/tasks.js";
import { ITEMS } from "../src/api/capabilities/items.js";
import { place } from "../web/src/components/ui/popover.js";
import { AT, RESPONSES, SESSION, cmd, installShellFixtures, items, mount, overview, state } from "./ui-shell-fixtures.js";

installShellFixtures();

/** The bar's commands as the registry declares them, so a renamed capability fails here. */
const IDS = ["items.command", "tasks.create", "pauses.stop-agents", "pauses.resume"];
const DECLARED = [...COMMANDS, ...PAUSES, ...TASKS, ...ITEMS].map((c) => ({ id: c.id }));
const OWNER_PAUSE = { name: "owner", ends_at: null, since: AT };
const spend = (days) => ({ as_of: AT, today: "2026-11-07", week_start: "2026-11-02", days });
const day = (d, cost_usd) => ({ day: d, cost_usd, tokens: 1, runs: 1, unknown: 0, top: [] });

const saved = { ...RESPONSES };
beforeEach(() => {
  Object.assign(RESPONSES, {
    "/api/v1/session": SESSION,
    "/api/v1/commands": { capabilities: DECLARED },
    "/api/v1/pauses": { pauses: [], csrf_token: "tok-p" },
    "/api/v1/projects": { projects: [{ slug: "garden", name: "Garden" }, { slug: "home-lab", name: "Home lab" }] },
    "/api/v1/workers": { as_of: AT, workers: [{ owner: "host:7:0", running: 2 }, { owner: "host:7:1", running: 1 }] },
    "/api/v1/spend": spend([day("2026-11-06", 99), day("2026-11-07", 12.5)]),
    "/api/v1/items": { ...items, items: [{ ...items.items[0], blocked_reason: "floor", commands: [cmd("approve")] }, ...items.items.slice(1)] },
  });
  vi.stubGlobal("innerWidth", 1280);
});
afterEach(() => {
  for (const k of Object.keys(RESPONSES)) delete RESPONSES[k];
  Object.assign(RESPONSES, saved);
});

const at = (path) => {
  history.replaceState(null, "", path);
  mount();
};
const header = () => document.querySelector("header.panel");
const figures = () => [...header().querySelectorAll("[data-figure]")].map((a) => [a.textContent, a.getAttribute("href")]);
const reads = (path) => state.fetched.filter((u) => u.split("?")[0] === path).length;

describe("the top bar", () => {
  it("has projects first, then Search or run, then the figures, the mode, Stop all agents and More", async () => {
    at("/app/health");
    await waitFor(() => expect(figures()).toHaveLength(3));
    const order = [...header().querySelectorAll("button, a, [data-testid=mode]")].map((e) => e.getAttribute("aria-label") ?? e.textContent);
    expect(order).toEqual(["Projects", "Search or run", "3 working now. Open Runners", "$12.50 today, the cost of agent runs. Open Cost", "Needs you 4. Open Tasks", "Stop all agents", "More"]);
    expect(header().className.split(" ")).not.toContain("flex-wrap");
  });

  it("each figure links to its page: runs held by every worker, the day that is today, and the Needs you count", async () => {
    at("/app/health");
    await waitFor(() => expect(figures()).toEqual([
      ["3 working", "/app/health?tab=runners"], ["$12.50 today", "/app/health?tab=spend"], ["Needs you 4", "/app/tasks"],
    ]));
  });

  it("only Needs you has a pill, and only while something needs you", async () => {
    at("/app/health");
    await waitFor(() => expect(figures()).toHaveLength(3));
    expect([...header().querySelectorAll("[data-figure]")].filter((a) => a.querySelector("[class*=bg-]")).map((a) => a.textContent)).toEqual(["Needs you 4"]);
  });

  it("a zero has no pill, and a day without runs costs $0.00", async () => {
    Object.assign(RESPONSES, {
      "/api/v1/workers": { as_of: AT, workers: [] },
      "/api/v1/spend": spend([day("2026-11-06", 99)]),
      "/api/v1/overview": { ...overview, needs_you: 0 },
    });
    at("/app/health");
    await waitFor(() => expect(figures().map((f) => f[0])).toEqual(["0 working", "$0.00 today", "Needs you 0"]));
    expect(header().querySelectorAll("[data-figure] [class*=bg-]")).toHaveLength(0);
  });

  it("as the window narrows the cost leaves first, then the working count; Needs you stays, and a figure not shown is not read", async () => {
    for (const [width, shown, spends, workers] of [[1279, ["3 working", "Needs you 4"], 0, 1], [1023, ["Needs you 4"], 0, 0], [390, ["Needs you 4"], 0, 0]]) {
      vi.stubGlobal("innerWidth", width);
      state.fetched = [];
      at("/app/rules");
      await waitFor(() => expect(figures().map((f) => f[0])).toEqual(shown));
      expect([reads("/api/v1/spend"), reads("/api/v1/workers")], String(width)).toEqual([spends, workers]);
      cleanup();
    }
  });

  it("Search or run shows its words and ⌘K from 820px up and an icon below; both open the dialog", async () => {
    for (const [width, text] of [[820, "Search or run"], [819, ""]]) {
      vi.stubGlobal("innerWidth", width);
      at("/app/health");
      const bar = within(header()).getByRole("button", { name: "Search or run" });
      expect([bar.textContent, bar.getAttribute("aria-keyshortcuts")]).toEqual([text, "Meta+K"]);
      fireEvent.click(bar);
      expect(screen.getByRole("dialog", { name: "Search" })).toBeTruthy();
      cleanup();
    }
  });

  it("the cost is read once a minute, not at every poll", async () => {
    at("/app/rules");
    await waitFor(() => expect(figures()).toHaveLength(3));
    const before = reads("/api/v1/workers");
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(reads("/api/v1/workers")).toBeGreaterThan(before + 5);
    expect(reads("/api/v1/spend")).toBe(1);
  });

  it("a failed update stands in for the figures", async () => {
    delete RESPONSES["/api/v1/overview"];
    at("/app/health");
    expect(await within(header()).findByText("update failed")).toBeTruthy();
    expect(figures()).toEqual([]);
  });
});

describe("the project switcher", () => {
  const open = async () => {
    fireEvent.click(within(header()).getByRole("button", { name: "Projects" }));
    const list = await screen.findByRole("list", { name: "Projects" });
    return within(list).getAllByRole("link");
  };

  it("reads the projects only when opened; picking one opens Tasks filtered to it, and All projects goes back", async () => {
    at("/app/health");
    expect(reads("/api/v1/projects")).toBe(0);
    const links = await open();
    expect(links.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("aria-current")])).toEqual([
      ["All projects", "/app/tasks", null], ["Garden", "/app/tasks?project=garden", null], ["Home lab", "/app/tasks?project=home-lab", null],
    ]);
    fireEvent.click(links[1]);
    expect(location.pathname + location.search).toBe("/app/tasks?project=garden");
    expect(screen.queryByRole("list", { name: "Projects" })).toBeNull();
    await waitFor(() => expect(state.fetched).toContain("/api/v1/tasks?project=garden"));
    // On Tasks another pick filters the open page again, and the open one is marked.
    const again = await open();
    expect(again.map((a) => a.getAttribute("aria-current"))).toEqual([null, "true", null]);
    fireEvent.click(again[2]);
    await waitFor(() => expect(state.fetched).toContain("/api/v1/tasks?project=home-lab"));
    fireEvent.click((await open())[0]);
    expect(location.pathname + location.search).toBe("/app/tasks");
    expect((await open()).map((a) => a.getAttribute("aria-current"))).toEqual(["true", null, null]);
  });

  it("its popover opens under it, over no other control of the bar, and stays inside a narrow window", () => {
    const chip = { left: 72, right: 181, top: 8, bottom: 40 };
    const panel = { width: 320, height: 200 };
    expect(place(chip, panel, { width: 1280, height: 900 }, "below")).toEqual({ left: 72, top: 48 });
    expect(place(chip, panel, { width: 390, height: 900 }, "below")).toEqual({ left: 62, top: 48 });
    expect(place(chip, panel, { width: 1280, height: 900 })).toEqual({ left: 189, top: 8 });
  });

  it("Back goes through the picks one by one, and the rail's Tasks clears the filter", async () => {
    at("/app/health");
    for (const n of [1, 2]) fireEvent.click((await open())[n]);
    const tab = () => screen.getByRole("tablist", { name: "Project" }).querySelector("[aria-selected=true]").textContent;
    await waitFor(() => expect(tab()).toMatch(/home-lab|Home lab/));
    act(() => history.back());
    await waitFor(() => expect(tab()).toMatch(/garden|Garden/));
    fireEvent.click(within(screen.getByRole("complementary", { name: "Sidebar" })).getByRole("link", { name: /^Tasks/ }));
    await waitFor(() => expect(tab()).toBe("All projects"));
    expect(location.search).toBe("");
  });
});

describe("Search or run's commands", () => {
  const search = (text) => {
    if (!screen.queryByRole("dialog", { name: "Search" })) fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    fireEvent.change(within(screen.getByRole("dialog", { name: "Search" })).getByRole("searchbox"), { target: { value: text } });
  };
  const rows = () => screen.queryAllByRole("option").map((o) => o.textContent);
  const press = async (name) => fireEvent.click(await screen.findByRole("button", { name }));
  const ready = async () => {
    at("/app/tasks?tab=work");
    await screen.findAllByText("Spec waiting");
  };

  it("finds a page, an item and a command", async () => {
    await ready();
    search("health");
    expect(rows()[0]).toBe("HealthPages");
    search("spec wait");
    expect(rows()[0]).toBe("Spec waitingItems");
    search("pause");
    await waitFor(() => expect(rows()[0]).toBe("Pause agentsActions"));
  });

  it("an item's title is cut at two lines, and its result is named by the whole title", async () => {
    const title = "Settings page: a title that keeps going ".repeat(6).trim();
    RESPONSES["/api/v1/items"] = { ...items, items: [{ ...items.items[0], title }, ...items.items.slice(1)] };
    at("/app/tasks?tab=work");
    await screen.findAllByText(title);
    search("keeps going");
    const row = within(screen.getByRole("dialog")).getByRole("button", { name: `${title} Items` });
    expect(row.querySelector("span").className).toContain("line-clamp-2");
  });

  it("offers approve, new task, pause and resume, each only when the API declares its capability", async () => {
    const offered = async () => {
      await ready();
      search("a");
      await waitFor(() => expect(reads("/api/v1/commands")).toBeGreaterThan(0));
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
      const got = rows().filter((r) => /^(Approve:|New task:|Pause agents|Resume agents)/.test(r));
      cleanup();
      return got;
    };
    expect(await offered()).toEqual(["Approve: Spec waitingActions", "Pause agentsActions", "New task: aActions"]);
    RESPONSES["/api/v1/pauses"] = { pauses: [OWNER_PAUSE], csrf_token: "tok-p" };
    expect(await offered()).toEqual(["Approve: Spec waitingActions", "Resume agentsActions", "New task: aActions"]);
    state.fetched = [];
    RESPONSES["/api/v1/commands"] = { capabilities: DECLARED.filter((c) => !IDS.includes(c.id)) };
    expect(await offered()).toEqual([]);
  });

  it("Pause agents asks first, in Stop all agents' own dialog, and posts only on its confirm", async () => {
    await ready();
    search("stop all");
    await press(/^Pause agents/);
    const ask = screen.getByRole("dialog", { name: "Stop all agents?" });
    expect(state.posts).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Stop all agents" }));
    await waitFor(() => expect(state.posts.map((p) => [p.url, p.headers["x-csrf-token"], p.body])).toEqual([["/api/v1/agents/stop", "tok-p", {}]]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Resume agents sends at once; a refusal stays in the dialog", async () => {
    RESPONSES["/api/v1/pauses"] = { pauses: [OWNER_PAUSE], csrf_token: "tok-p" };
    state.postAnswer = { status: 403, body: { error: "Only the owner may resume." } };
    await ready();
    search("resume");
    await press(/^Resume agents/);
    expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toBe("Only the owner may resume.");
    state.postAnswer = { status: 200, body: { ended: true } };
    await press(/^Resume agents/);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(state.posts.map((p) => [p.url, p.body])).toEqual([["/api/v1/pauses/resume", { name: "owner" }], ["/api/v1/pauses/resume", { name: "owner" }]]);
  });

  it("New task stands last and adds the typed words; a retry after an error keeps its id", async () => {
    state.postAnswer = { status: 500, body: { error: "Store busy." } };
    await ready();
    search("  Buy oat milk ");
    await waitFor(() => expect(rows()).toEqual(["New task: Buy oat milkActions"]));
    const field = within(screen.getByRole("dialog")).getByRole("searchbox");
    fireEvent.keyDown(field, { key: "Enter" });
    expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toBe("Store busy.");
    state.postAnswer = { status: 200, body: { task: {} } };
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const [first, second] = state.posts;
    expect([first.url, first.body.words, first.headers["x-csrf-token"]]).toEqual(["/api/v1/tasks", "Buy oat milk", "tok-123"]);
    expect(first.body.id).toMatch(/^tk_[0-9a-f]{32}$/);
    expect(second.body).toEqual(first.body);
    expect(document.querySelector("[data-toast]").textContent).toBe("Task added: Buy oat milk");
  });

  it("with no text there is no New task, and no item command help", async () => {
    await ready();
    search("");
    await waitFor(() => expect(rows()).toContain("Pause agentsActions"));
    expect(rows().some((r) => r.startsWith("New task"))).toBe(false);
    expect(document.querySelector("[data-command-help]")).toBeNull();
  });
});
