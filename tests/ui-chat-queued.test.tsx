// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// A confirmed desktop goal that waits in the desktop queue (web/src/views/chat-held.tsx, design 09-dashboard-chat).
const MODULE = "../web/src/views/chat-held.js";
const { ChatHeld } = (await import(/* @vite-ignore */ MODULE)) as {
  ChatHeld: FunctionComponent<{ held: { id: string; tool: string; summary?: string; state?: "confirmed" }[]; token: string | undefined; onAnswered: (id: string, s: string) => void }>;
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const WAITING = { status: "waiting", steps: [], result: null, end_screenshot: false, queued: { run_id: "cg_hw_1", ahead: 2 } };

function mount(fetcher: (url: string) => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { calls.push(url); return fetcher(url); }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(ChatHeld, { held: [{ id: "hw_1", tool: "computer_goal", summary: "Open Notes", state: "confirmed" }], token: "tok", onAnswered: () => {} })));
  return calls;
}
const route = (progress: unknown, other: (url: string) => Response = () => json({})) => (url: string) => (url.includes("/computer/progress") ? json(progress) : other(url));

describe("a queued desktop goal on the held card", () => {
  it("shows the waiting line as a Badge, with Cancel as a secondary Button and no steps", async () => {
    mount(route(WAITING));
    const line = await screen.findByText("waiting for the desktop (2 ahead)");
    expect(line.closest("[data-level=queued]")).not.toBeNull();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel.getAttribute("data-action")).toBe("queued_cancel");
    expect(document.querySelector("[data-computer-run]")).toBeNull();
  });

  it("shows the live steps and no waiting line once the run starts", async () => {
    mount(route({ status: "running", steps: [{ step: 1, at: "2026-12-15T10:00:00.000Z", words: "Clicked Open", screenshot: false }], result: null, end_screenshot: false }));
    await waitFor(() => expect(document.body.textContent).toContain("Clicked Open"));
    expect(document.querySelector("[data-queued]")).toBeNull();
  });

  it("Cancel calls computer.cancel with the run id", async () => {
    const calls: { url: string; body: string }[] = [];
    mount(route(WAITING, (url) => url.includes("/computer/cancel") ? json({ run_id: "cg_hw_1" }) : json({})));
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return String(url).includes("/computer/progress") ? json(WAITING) : json({ run_id: "cg_hw_1" });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/computer/cancel"))).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/computer/cancel"))!.body)).toEqual({ run_id: "cg_hw_1" });
  });

  it("says so when the cancel failed", async () => {
    mount(route(WAITING, () => json({ error: "no" }, 404)));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await screen.findByText("The run was not cancelled. Try again.");
  });
});
