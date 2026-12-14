// @vitest-environment jsdom
// The app's first page (design 09-dashboard-shell): /app/ opens the Chat page's start screen, from stored data alone.
import { render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { redirectFor, routeFor } from "../web/src/pages.js";
import { App, SLOW, TOKEN, ask, fake, json, wrap } from "./ui-chat-fake.js";

const NEEDS = { kind: "item" as const, id: "wi_plan", title: "Read the repo", state: "needs_approval" };
const open = (path: string) => {
  history.replaceState(null, "", path);
  render(wrap(createElement(App)));
};

describe("the first page", () => {
  it.each(["/app/", "/app"])("%s opens the start screen, with what needs you and the message box", async (path) => {
    fake.starters = [NEEDS];
    open(path);
    const card = await screen.findByRole("link", { name: "Plan to approve: Read the repo" }, SLOW);
    expect(card.getAttribute("href")).toBe("/app/items/wi_plan");
    expect(screen.getByLabelText("Your message")).toBeTruthy();
    expect(location.pathname).toBe("/app/chat");
    expect(screen.getByRole("link", { name: "Chat" }).getAttribute("aria-current")).toBe("page");
  });

  it("keeps a query given with it, and an unknown path still opens Tasks", () => {
    expect(redirectFor("/app/", "?item=wi_1")).toBe("/app/chat?item=wi_1");
    expect(redirectFor("/app/tasks")).toBeNull();
    expect(routeFor("/app/no-such-page").page.path).toBe("tasks");
  });

  it("shows its cards with no model call: it only reads", async () => {
    fake.starters = [NEEDS];
    open("/app/");
    await screen.findByRole("link", { name: "Plan to approve: Read the repo" }, SLOW);
    // chat.send and chat.continue are the two calls that reach a model; both are POSTs.
    expect(fake.fetched).toContain("GET /api/v1/chat/starters");
    expect(fake.fetched.filter((f) => !f.startsWith("GET "))).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("with no model set up, or a model that is down, what needs you stays a link, also after a send fails and New chat", async () => {
    fake.starters = [NEEDS];
    fake.sendStatus = 503;
    fake.sendBody = { error: "The chat has no model." };
    const base = fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (String(url).includes("/api/v1/chat/mode") ? json(503, { error: "No model." }) : base(url, init))));
    open("/app/");
    const name = "Plan to approve: Read the repo";
    expect((await screen.findByRole("link", { name }, SLOW)).getAttribute("href")).toBe("/app/items/wi_plan");
    await ask("What now?");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toContain("Chat is off: no model is set up yet.");
    expect(fake.sends.map((s) => s.token)).toEqual([TOKEN]);
    screen.getByRole("button", { name: "New chat" }).click();
    await waitFor(() => expect(screen.getByRole("link", { name }).getAttribute("href")).toBe("/app/items/wi_plan"), SLOW);
  });
});
