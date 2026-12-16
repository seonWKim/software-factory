// @vitest-environment jsdom
// The two side columns collapse (web/src/shell/side-column.tsx): the tabs of Tasks and Settings (design 09-dashboard-shell), the
// Chat page's recent chats to their toggle (design 09-dashboard-chat). Each choice is kept in this browser.

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installShellFixtures, mount } from "./ui-shell-fixtures.js";

installShellFixtures();
beforeEach(() => void (window.innerWidth = 1024));
afterEach(() => void (window.innerWidth = 1024));

const column = (page: string) => screen.getByRole("navigation", { name: `${page} sections` });
const toggle = (page = "Tasks") => within(column(page)).getByRole("button", { name: `${page} sections` });
const links = (page: string) => within(column(page)).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("aria-current")]);
const commandB = (at: Element = document.body) => fireEvent.keyDown(at, { key: "b", metaKey: true });
const at = (path: string) => {
  history.replaceState(null, "", path);
  mount();
};
const reload = () => {
  cleanup();
  mount();
};

describe("the second column", () => {
  it("lists the Tasks page's tabs and marks the open one; the page has no tab bar of its own; a tab switches in place", async () => {
    at("/app/tasks");
    expect(links("Tasks")).toEqual([["Tasks", "/app/tasks", "page"], ["Work", "/app/tasks?tab=work", null]]);
    expect(screen.queryByRole("radiogroup", { name: "Page" })).toBeNull();
    const work = within(column("Tasks")).getByRole("link", { name: "Work" });
    work.focus();
    fireEvent.click(work);
    expect(location.pathname + location.search).toBe("/app/tasks?tab=work");
    expect(links("Tasks").map((l) => l[2])).toEqual([null, "page"]);
    expect(document.activeElement).toBe(work);
    expect(await screen.findByRole("tablist", { name: "Filter by state" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "Page" })).toBeNull();
  });

  it("lists the same groups beside Rules, Plugins and Settings, from the first frame, marking the open view", () => {
    const hrefs = (page: string) => links(page).map((l) => l[1]);
    const open = (page: string) => links(page).filter((l) => l[2] === "page").map((l) => l[0]);
    at("/app/settings");
    const all = hrefs("Settings");
    expect(all).toContain("/app/settings?tab=advanced");
    expect(open("Settings")).toEqual(["General"]);
    expect(screen.queryByRole("tablist", { name: "Settings section" })).toBeNull();
    cleanup();
    at("/app/rules");
    expect(hrefs("Rules")).toEqual(all);
    expect(open("Rules")).toEqual(["Rules"]);
    cleanup();
    at("/app/plugins?tab=tools");
    expect(hrefs("Plugins")).toEqual(all);
    expect(open("Plugins")).toEqual(["Tools"]);
    expect(screen.getByRole("tablist", { name: "Kind" })).toBeTruthy();
    // The groups are taller than 40% of a 768px window, so they scroll with the page: check:responsive fails a sticky
    // box that tall (tall-fixed). A short tab list (Tasks) stays sticky.
    expect(column("Plugins").querySelector(".sticky")).toBeNull();
    cleanup();
    at("/app/tasks");
    expect(column("Tasks").querySelector(".sticky")).not.toBeNull();
  });

  it("a page with nothing to list has none", () => {
    for (const page of ["chat", "calendar", "health", "data", "proposals", "items/wi_1"]) {
      at(`/app/${page}`);
      expect(document.querySelector("[data-second-column]"), page).toBeNull();
      cleanup();
    }
  });

  it("collapses to its toggle, which keeps the focus, and the page shows its own tab bar; one choice for both pages, kept over a reload", async () => {
    at("/app/tasks");
    const b = toggle();
    const list = document.getElementById(b.getAttribute("aria-controls")!)!;
    expect([b.getAttribute("aria-expanded"), list.hidden]).toEqual(["true", false]);
    act(() => b.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("Hide this list⌘B");
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), list.hidden]).toEqual(["false", true]);
    expect(document.activeElement).toBe(b);
    expect(screen.getByRole("tooltip").textContent).toBe("Show the Tasks list⌘B");
    expect(screen.getByRole("radiogroup", { name: "Page" })).toBeTruthy();
    reload();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    cleanup();
    at("/app/settings");
    expect(toggle("Settings").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle("Settings"));
    expect(links("Settings").length).toBeGreaterThan(3);
  });

  it("⌘B presses the toggle, from a field too; the focus of a hidden tab goes to the toggle; the shortcut list says so", async () => {
    at("/app/tasks");
    fireEvent.keyDown(document.body, { key: "b" });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    within(column("Tasks")).getByRole("link", { name: "Work" }).focus();
    commandB();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
    commandB(await waitFor(() => document.querySelector("[data-quick-add]")!));
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" }).textContent).toContain("Show or hide the list beside the page");
  });

  it("below 820px there is none, ⌘B changes no choice, and the page shows its own tab bar", () => {
    window.innerWidth = 819;
    at("/app/tasks");
    expect(document.querySelector("[data-second-column]")).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Page" })).toBeTruthy();
    commandB();
    expect(localStorage.getItem("sf.shell.column")).toBeNull();
  });

  it("with no stored choice it starts open from 1024px up and closed below, also when the window is resized; a stored choice wins at any width", () => {
    const openAt = (width: number) => {
      window.innerWidth = width;
      at("/app/tasks");
      const open = toggle().getAttribute("aria-expanded");
      cleanup();
      return open;
    };
    expect([820, 1023, 1024].map(openAt)).toEqual(["false", "false", "true"]);
    window.innerWidth = 1024;
    at("/app/tasks");
    window.innerWidth = 1023;
    fireEvent(window, new Event("resize"));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("sf.shell.column")).toBeNull();
    fireEvent.click(toggle());
    cleanup();
    expect([820, 1023, 1024].map(openAt)).toEqual(["true", "true", "true"]);
    window.innerWidth = 1024;
    at("/app/tasks");
    fireEvent.click(toggle());
    cleanup();
    expect([820, 1024].map(openAt)).toEqual(["false", "false"]);
  });
});

describe("the recent chats column", () => {
  const chats = () => within(screen.getByRole("navigation", { name: "Recent chats" }));
  const button = () => chats().getByRole("button", { name: "Recent chats" });
  const list = () => document.querySelector<HTMLElement>("[data-chat-list]")!;

  it("collapses to its toggle, which keeps the focus; New chat moves above the conversation", async () => {
    history.replaceState(null, "", "/app/chat");
    mount();
    const b = button();
    expect(document.getElementById(b.getAttribute("aria-controls")!)).toBe(list());
    b.focus();
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), screen.getByRole("tooltip").textContent, list().hidden]).toEqual(["false", "Show the recent chats⌘B", true]);
    expect(document.activeElement).toBe(b);
    expect(chats().getAllByRole("button")).toEqual([b]);
    const actions = within(document.querySelector<HTMLElement>("[data-chat-actions]")!);
    expect(actions.getAllByRole("button").map((x) => x.textContent)).toEqual(["New chat"]);
    fireEvent.click(b);
    expect([b.getAttribute("aria-expanded"), list().hidden]).toEqual(["true", false]);
    await waitFor(() => expect(actions.queryAllByRole("button")).toEqual([]));
  });

  it("stays collapsed after a reload, apart from the second column's choice; below 1024px the panel opens the whole list", async () => {
    history.replaceState(null, "", "/app/chat");
    mount();
    fireEvent.click(button());
    reload();
    expect(list().hidden).toBe(true);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("sf.shell.column")).toBeNull();
    cleanup();
    window.innerWidth = 800;
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Recent chats" }));
    const panel = within(await screen.findByRole("dialog", { name: "Recent chats" }));
    expect(list().hidden).toBe(false);
    expect(panel.getByRole("button", { name: "New chat" })).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Recent chats" })).toBeNull();
  });

  it("⌘B hides and shows it while the message box has the focus, where the plain keys still type", () => {
    history.replaceState(null, "", "/app/chat");
    mount();
    const box = document.querySelector("main textarea")!;
    commandB(box);
    expect(list().hidden).toBe(true);
    commandB(box);
    expect(list().hidden).toBe(false);
    fireEvent.keyDown(box, { key: "g" });
    fireEvent.keyDown(box, { key: "t" });
    expect(location.pathname).toBe("/app/chat");
  });
});
