// @vitest-environment jsdom
// @ts-nocheck -- same reason as tests/data-page.test.tsx: tsconfig.test.json has no DOM and no JSX.
// The icon rail (web/src/shell/rail.tsx, design 09-dashboard-shell): every page an icon with a tooltip and its keys.

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RESPONSES, installShellFixtures, mount, overview, waitBadge } from "./ui-shell-fixtures.js";

installShellFixtures();

const rail = () => screen.getByRole("complementary", { name: "Sidebar" });
const press = (...keys: string[]) => keys.forEach((key) => fireEvent.keyDown(document.body, { key }));
const PAGES = [
  ["Chat", "/app/chat", "c"], ["Tasks", "/app/tasks", "t"], ["Calendar", "/app/calendar", "e"], ["Health", "/app/health", "h"],
  ["Rules", "/app/rules", "r"], ["Plugins", "/app/plugins", "p"], ["Settings", "/app/settings", "s"],
] as const;
const icon = (name: string) => within(rail()).getByRole("link", { name: new RegExp(`^${name}`) });

describe("the icon rail", () => {
  it("opens every page by its icon and by its keys, and marks only that page, in the selected tint", () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const open = () => [location.pathname, within(rail()).getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page" || a.className.includes("bg-selected")).map((a) => a.getAttribute("href"))];
    for (const [name, href] of PAGES) {
      fireEvent.click(icon(name));
      expect(open(), name).toEqual([href, [href]]);
    }
    for (const [name, href, key] of PAGES) {
      press("g", key);
      expect(open(), `g ${key}: ${name}`).toEqual([href, [href]]);
    }
  });

  it("each icon's tooltip, on hover and on keyboard focus, says the page and its keys; Shortcuts says ?", () => {
    mount();
    const tip = () => screen.getByRole("tooltip").textContent;
    for (const [name, , key] of PAGES) {
      fireEvent.mouseEnter(icon(name).parentElement!);
      expect(tip()).toBe(`${name}g${key}`);
      fireEvent.mouseLeave(icon(name).parentElement!);
      expect(screen.queryByRole("tooltip")).toBeNull();
    }
    const help = within(rail()).getByRole("button", { name: "Shortcuts" });
    act(() => help.focus());
    expect(tip()).toBe("Shortcuts?");
    fireEvent.click(help);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
  });

  it("a dot on the Tasks icon and the count in its name, only while something needs you", async () => {
    const dots = () => [...rail().querySelectorAll("[data-count-dot]")].map((d) => d.closest("a")!.getAttribute("href"));
    mount();
    await waitBadge();
    expect(dots()).toEqual(["/app/tasks"]);
    cleanup();
    const was = RESPONSES["/api/v1/overview"];
    RESPONSES["/api/v1/overview"] = { ...overview, needs_you: 0 };
    try {
      mount();
      await waitFor(() => expect(within(rail()).getByRole("link", { name: "Tasks" })).toBeTruthy());
      expect(dots()).toEqual([]);
    } finally {
      RESPONSES["/api/v1/overview"] = was;
    }
  });

  it("is the same 56px at every width, with no toggle", () => {
    const seen = [390, 820, 1440].map((w) => {
      vi.stubGlobal("innerWidth", w);
      history.replaceState(null, "", "/app/tasks");
      mount();
      const got = [rail().className, within(rail()).getAllByRole("button").map((b) => b.getAttribute("aria-label"))];
      cleanup();
      return got;
    });
    expect(seen[0]![0]).toMatch(/\bw-14\b.*\bshrink-0\b/);
    expect(seen[0]![1]).toEqual(["Shortcuts"]);
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
  });

  it("the Tasks icon and g t go back to the Tasks tab from Work, whose address the tab switch wrote in place", async () => {
    history.replaceState(null, "", "/app/tasks");
    mount();
    for (const back of [() => fireEvent.click(icon("Tasks")), () => press("g", "t")]) {
      fireEvent.click(within(screen.getByRole("navigation", { name: "Tasks sections" })).getByRole("link", { name: "Work" }));
      expect(location.search).toBe("?tab=work");
      back();
      expect(location.pathname + location.search).toBe("/app/tasks");
      expect(await screen.findByRole("tablist", { name: "Project" })).toBeTruthy();
    }
  });
});
