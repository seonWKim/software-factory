// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The held card (web/src/views/chat-held.tsx): what the chat holds, in the owner's words (design 09-dashboard-chat).
const MODULE = "../web/src/views/chat-held.js";
const { ChatHeld } = (await import(/* @vite-ignore */ MODULE)) as {
  ChatHeld: FunctionComponent<{ held: { id: string; tool: string; summary?: string; body?: string; state?: "confirmed" | "cancelled" | "answered" }[]; token: string | undefined; onAnswered: (id: string, s: string) => void }>;
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const card = (h: { tool: string; summary?: string; body?: string; state?: "confirmed" }) =>
  render(createElement(ChatHeld, { held: [{ id: "hw_1", ...h }], token: "tok", onAnswered: () => {} }));

const client = new QueryClient();
const queried = (props: Parameters<typeof ChatHeld>[0]) => createElement(QueryClientProvider, { client }, createElement(ChatHeld, props));

describe("the held card", () => {
  it("names the task a held add_task adds", () => {
    card({ tool: "add_task", summary: "Fix login" });
    expect(document.body.textContent).toContain("Add this task? “Fix login”");
  });

  it("names the change a held build_change builds, with a Build button", () => {
    card({ tool: "build_change", summary: "Update the README to say X" });
    expect(document.body.textContent).toContain("Build this change? “Update the README to say X”");
    expect(screen.getByRole("button", { name: "Build" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("shows what the change is under its title, as the plain text it is", () => {
    card({ tool: "build_change", summary: "Name the port", body: "Add **4310** to <b>README.md</b>.\nUnder Start." });
    const body = document.querySelector("[data-held-body]")!;
    expect(body.textContent).toBe("Add **4310** to <b>README.md</b>.\nUnder Start.");
    expect(body.children).toHaveLength(0);
  });

  it("draws no empty body", () => {
    card({ tool: "add_task", summary: "Fix login", body: "" });
    expect(document.querySelector("[data-held-body]")).toBeNull();
  });

  it("shows the goal of a held computer_goal", () => {
    card({ tool: "computer_goal", summary: "Open Notes and list the files" });
    expect(document.body.textContent).toContain("Run this on your desktop? “Open Notes and list the files”");
  });

  it("names what a plugin import holds", () => {
    card({ tool: "plugins_import", summary: "3 skills: a, b, c" });
    expect(document.body.textContent).toContain("Import 3 skills: a, b, c?");
  });

  it.each(["add_task", "computer_goal", "plugins_import", "suggestion_answer", "other"])("%s with no summary shows the fallback line", (tool) => {
    card({ tool });
    expect(document.body.textContent).toContain("The chat wants to change something. Confirm to let it.");
    expect(document.body.textContent).not.toContain("This");
    expect(document.body.textContent).not.toMatch(/Add this task\?|Run this on your desktop\?/);
  });

  it("names the task after Confirm", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ state: "confirmed" }), { status: 200, headers: { "content-type": "application/json" } })));
    const answered: string[] = [];
    const { rerender } = render(queried({ held: [{ id: "hw_1", tool: "add_task", summary: "Fix login" }], token: "tok", onAnswered: (_id, s) => void answered.push(s) }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(answered).toEqual(["confirmed"]));
    rerender(queried({ held: [{ id: "hw_1", tool: "add_task", summary: "Fix login", state: "confirmed" }], token: "tok", onAnswered: () => {} }));
    expect(document.body.textContent).toContain("Confirmed. Adding “Fix login”.");
  });
});
