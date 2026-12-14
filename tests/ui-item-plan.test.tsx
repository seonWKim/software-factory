// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../web/src/App.js";

// The item page's Plan tab (design 09-dashboard-item): Goal, Approach and Phases Cards, each phase with its state and
// one next step (Open, or Retry for a failed phase); the Overview's link to the tab and the toolbar's three tabs.

const AT = "2026-12-14T00:00:00.000Z";
const TOKEN = "tok_plan";
const why = { code: "human", reason_code: "person", params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null };
const src = (id: string) => ({ type: "local", id: `local-${id}`, link: `local:${id}` });
const phase = (n: number, extra: object) => ({ id: `wi_ph${n}`, phase: n, title: `Phase ${n} title`, stage: "NEW", source: src(`ph${n}`), item_phase: "queued", held_behind: null, ...extra });
const detail = (id: string, extra: object) => ({
  as_of: AT,
  item: {
    id, source: src(id), title: `Item ${id}`, stage: "IMPLEMENT", close_reason: null, blocked_on: "none", blocked_reason: null, tier: 1, loop_count: 0,
    restart_count: 0, token_cost: 0, change_ref: null, change_url: null, phases: [], version: 1, created_at: AT, updated_at: AT, item_phase: "running",
    reason_code: "person", why, has_changes: false, ...extra,
  },
  timeline: [], runs: [], commands: [], replies: [],
});

let split: ReturnType<typeof detail>;
let single: ReturnType<typeof detail>;
let posts: { url: string; body: unknown }[];

beforeEach(() => {
  posts = [];
  split = detail("wi_parent", {
    plan: { goal: "Make the plan visible. Show each phase.", approach: "Add a tab with three cards. ".repeat(40) },
    phases: [phase(1, { item_phase: "merged" }), phase(2, { item_phase: "failed" }), phase(3, { item_phase: "held", held_behind: 2 })],
  });
  single = detail("wi_single", { plan: null });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      if (url === "/api/v1/items/wi_ph2/commands") split.item.phases[1].item_phase = "queued"; // the controller applied the retry
      return new Response(JSON.stringify({ seq: 1 }), { status: 202, headers: { "content-type": "application/json" } });
    }
    const path = url.split("?")[0];
    if (path === "/api/v1/session") return ok({ as_of: AT, csrf_token: TOKEN, commands_enabled: true, actor: "local:me", actor_source: "environment" });
    if (path === "/api/v1/overview") return ok({ as_of: AT, stages: {}, needs_you: 0, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 } });
    if (path === "/api/v1/items/wi_parent") return ok(split);
    if (path === "/api/v1/items/wi_single") return ok(single);
    if (path === "/api/v1/items/wi_ph2") return ok(detail("wi_ph2", {}));
    return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
  }));
  vi.stubGlobal("scrollTo", () => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(path: string) {
  history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
}

describe("item page: Plan tab", () => {
  it("lists every phase with its state, and a held phase says which phase it waits for", async () => {
    mount("/app/items/wi_parent?tab=plan");
    const list = await screen.findByRole("list", { name: "Phases" });
    const rows = [...list.querySelectorAll("[data-phase]")];
    expect(rows.map((r) => r.getAttribute("data-phase"))).toEqual(["1", "2", "3"]);
    expect(rows.map((r) => r.querySelector("[data-status]")!.getAttribute("data-status"))).toEqual(["merged", "failed", "held"]);
    expect(rows[2]!.textContent).toContain("Waiting for phase 2");
    expect(rows[0]!.textContent).not.toContain("Waiting for phase");
    // Open for a done phase, Retry for the failed one; no item ID on the page.
    expect(within(rows[0]!).getByRole("link", { name: "Open" })).toBeTruthy();
    expect(within(rows[1]!).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("wi_ph");
  });

  it("Retry sends retry for that phase's own item and the row's state changes", async () => {
    mount("/app/items/wi_parent?tab=plan");
    const list = await screen.findByRole("list", { name: "Phases" });
    const retry = within(list).getByRole("button", { name: "Retry" });
    await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/api/v1/items/wi_ph2/commands", body: { command: "retry" } });
    await waitFor(() => expect(list.querySelector('[data-phase="2"] [data-status]')!.getAttribute("data-status")).toBe("queued"));
    expect(within(list).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("an item that is not split shows one phase row, itself", async () => {
    mount("/app/items/wi_single?tab=plan");
    const list = await screen.findByRole("list", { name: "Phases" });
    const rows = list.querySelectorAll("[data-phase]");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Item wi_single");
    expect(rows[0]!.querySelector("[data-status]")!.getAttribute("data-status")).toBe("running");
    // With no spec, no Goal and no Approach.
    expect(screen.queryByRole("region", { name: "Goal" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Approach" })).toBeNull();
  });

  it("shows Goal, Approach and Phases as Cards, the Approach clamped", async () => {
    mount("/app/items/wi_parent?tab=plan");
    const goal = await screen.findByRole("region", { name: "Goal" });
    expect(goal.querySelector("[data-plan-goal]")!.textContent).toBe("Make the plan visible. Show each phase.");
    const approach = screen.getByRole("region", { name: "Approach" });
    expect(approach.querySelector("p.line-clamp-2")).not.toBeNull();
    expect(screen.getByRole("region", { name: "Phases" })).toBeTruthy();
  });

  it("the toolbar reads Overview, Plan; the Overview has no Phases card and one link to the Plan tab", async () => {
    mount("/app/items/wi_parent");
    const tabs = await screen.findByRole("tablist", { name: "Item views" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Overview", "Plan"]);
    expect(screen.queryByRole("region", { name: "Phases" })).toBeNull();
    const links = [...document.querySelectorAll("[data-plan-link]")];
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toContain("?tab=plan");
    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(location.search).toBe("?tab=plan");
    expect(await screen.findByRole("region", { name: "Phases" })).toBeTruthy();
  });
});
