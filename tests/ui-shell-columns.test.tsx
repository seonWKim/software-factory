// @vitest-environment jsdom
// The two side columns collapse (web/src/shell/side-column.tsx): the sidebar to icons (design 09-dashboard-shell), the
// Chat page's recent chats to their toggle (design 09-dashboard-chat). Each choice is kept in this browser.

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESPONSES, installShellFixtures, mount, overview, waitBadge } from "./ui-shell-fixtures.js";

installShellFixtures();
beforeEach(() => void (window.innerWidth = 1024));
afterEach(() => void (window.innerWidth = 1024));

const sidebar = () => screen.getByRole("complementary", { name: "Sidebar" });
const toggle = () => within(sidebar()).getByRole("button", { name: "Sidebar" });
const isIcons = () => sidebar().hasAttribute("data-collapsed");
const reload = () => {
  cleanup();
  mount();
};

describe("the sidebar", () => {
  it("collapses to icons and back; the toggle keeps the focus and names what it controls", () => {
    mount();
    const b = toggle();
    expect([b.getAttribute("aria-expanded"), isIcons()]).toEqual(["true", false]);
    expect(document.getElementById(b.getAttribute("aria-controls")!)).toBe(sidebar());
    b.focus();
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), b.title, isIcons()]).toEqual(["false", "Expand the sidebar (⌘B)", true]);
    expect(document.activeElement).toBe(b);
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), isIcons()]).toEqual(["true", false]);
  });

  it("collapsed, the links keep their names, tooltips and count, also after a reload, from the first frame", async () => {
    mount();
    fireEvent.click(toggle());
    reload();
    expect(isIcons()).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await waitBadge();
    expect(screen.getByRole("link", { name: "Calendar" }).title).toBe("Calendar");
  });

  it("a dot on Tasks' icon stands for the count in the icon sidebar, and only while something needs you", async () => {
    const dots = () => [...sidebar().querySelectorAll("[data-count-dot]")].map((d) => d.closest("a")!.title);
    mount();
    await waitBadge();
    expect(dots()).toEqual(["Tasks"]);
    // Drawn only with icons; with labels the count itself shows.
    expect(sidebar().querySelector("[data-count-dot]")!.className.split(" ")).toEqual(expect.arrayContaining(["hidden", "icon-side:block"]));
    const was = RESPONSES["/api/v1/overview"];
    RESPONSES["/api/v1/overview"] = { ...overview, needs_you: 0 };
    try {
      reload();
      await waitFor(() => expect(document.title).not.toContain("("));
      expect(await screen.findByRole("link", { name: "Tasks" })).toBeTruthy();
      expect(dots()).toEqual([]);
    } finally {
      RESPONSES["/api/v1/overview"] = was;
    }
  });

  it("⌘B toggles it, from nowhere but a field, and the shortcut list says so", () => {
    mount();
    fireEvent.keyDown(document.body, { key: "b" });
    expect(isIcons()).toBe(false);
    fireEvent.keyDown(document.body, { key: "b", metaKey: true });
    expect(isIcons()).toBe(true);
    fireEvent.keyDown(document.body, { key: "b", metaKey: true });
    expect(isIcons()).toBe(false);
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" }).textContent).toContain("Collapse or expand the sidebar");
  });

  it("below 1024px it has no toggle and ⌘B does not change the choice for a wider window", () => {
    window.innerWidth = 1023;
    mount();
    expect(within(sidebar()).queryByRole("button", { name: "Sidebar" })).toBeNull();
    fireEvent.keyDown(document.body, { key: "b", metaKey: true });
    window.innerWidth = 1024;
    reload();
    expect(isIcons()).toBe(false);
  });
});

describe("the recent chats column", () => {
  const column = () => within(screen.getByRole("navigation", { name: "Recent chats" }));
  const button = () => column().getByRole("button", { name: "Recent chats" });
  const list = () => document.querySelector<HTMLElement>("[data-chat-list]")!;

  it("collapses to its toggle, which keeps the focus; New chat moves above the conversation", async () => {
    history.replaceState(null, "", "/app/chat");
    mount();
    const b = button();
    expect(document.getElementById(b.getAttribute("aria-controls")!)).toBe(list());
    b.focus();
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), b.title, list().hidden]).toEqual(["false", "Show the recent chats", true]);
    expect(document.activeElement).toBe(b);
    expect(column().getAllByRole("button")).toEqual([b]);
    const actions = within(document.querySelector<HTMLElement>("[data-chat-actions]")!);
    expect(actions.getAllByRole("button").map((x) => x.textContent)).toEqual(["New chat"]);
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), list().hidden]).toEqual(["true", false]);
    await waitFor(() => expect(actions.queryAllByRole("button")).toEqual([]));
  });

  it("stays collapsed after a reload, apart from the sidebar's choice; below 1024px the panel opens the whole list", async () => {
    history.replaceState(null, "", "/app/chat");
    mount();
    fireEvent.click(button());
    reload();
    expect(list().hidden).toBe(true);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(isIcons()).toBe(false);
    cleanup();
    window.innerWidth = 800;
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Recent chats" }));
    const panel = within(await screen.findByRole("dialog", { name: "Recent chats" }));
    expect(list().hidden).toBe(false);
    expect(panel.getByRole("button", { name: "New chat" })).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Recent chats" })).toBeNull();
  });
});
