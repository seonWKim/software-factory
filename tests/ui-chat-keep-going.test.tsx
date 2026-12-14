// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The Keep going window on the chat page (web/src/views/chat-keep-going.tsx, design 09-dashboard-chat): the status line
// "Keeps going until <time>" with End now while a window runs, and the held start's card (chat-held.tsx).
const KEEP_GOING = "../web/src/views/chat-keep-going.js";
const HELD = "../web/src/views/chat-held.js";
const { ChatKeepGoing } = (await import(/* @vite-ignore */ KEEP_GOING)) as { ChatKeepGoing: FunctionComponent<{ token: string | undefined }> };
const { ChatHeld } = (await import(/* @vite-ignore */ HELD)) as {
  ChatHeld: FunctionComponent<{ held: { id: string; tool: string; keep_going?: { hours: number | null } }[]; token: string | undefined; onAnswered: (id: string, s: string) => void }>;
};
const { localClock } = (await import(/* @vite-ignore */ "../web/src/lib/format.js")) as { localClock: (at: string) => string };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ENDS = "2026-12-14T15:40:00.000Z";
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });

/** A fetch that answers chat.keep-going with `window` (null after End now) and records the posts. */
function server(window: { id: string; ends_at: string } | null) {
  let current = window;
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(String(url));
      if (String(url).endsWith("/keep-going/end")) current = null;
      return json(String(url).endsWith("/keep-going/end") ? { ended: true } : { state: "confirmed" });
    }
    return json({ window: current, without_asking: ["tasks", "calendar"], chat_runs: ["add_task", "remember_rule"], chat_asks: ["computer_goal", "build_change", "plugins_import"], max_hours: 4 });
  }));
  return posts;
}

const page = (node: ReturnType<typeof createElement>) => render(createElement(QueryClientProvider, { client: new QueryClient() }, node));

describe("the Keep going status line", () => {
  it("shows the end time and End now while a window runs; End now ends it without a held card", async () => {
    const posts = server({ id: "win_1", ends_at: ENDS });
    page(createElement(ChatKeepGoing, { token: "tok" }));
    await screen.findByText(`Keeps going until ${localClock(ENDS)}`);
    fireEvent.click(screen.getByRole("button", { name: "End now" }));
    await waitFor(() => expect(screen.queryByText(/Keeps going until/)).toBeNull());
    expect(posts).toEqual([expect.stringContaining("/api/v1/chat/keep-going/end")]);
  });

  it("draws nothing when no window runs", async () => {
    server(null);
    const { container } = page(createElement(ChatKeepGoing, { token: "tok" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("button", { name: "End now" })).toBeNull();
  });
});

describe("the held Keep going card", () => {
  it("says what runs without asking, what still asks and the end, with Start", async () => {
    server(null);
    page(createElement(ChatHeld, { held: [{ id: "hw_1", tool: "call_write", keep_going: { hours: 2 } }], token: "tok", onAnswered: () => {} }));
    await screen.findByRole("button", { name: "Start" });
    const text = document.body.textContent ?? "";
    expect(text).toContain("Runs without asking: adding a to-do, remembering a rule, ordinary changes to tasks, calendar.");
    expect(text).toContain("Still asks: approve, merge, retry, removing a chat, desktop runs, building a change, importing plugins.");
    expect(text).toMatch(/Ends at /);
  });

  it("offers Extend while a window runs", async () => {
    server({ id: "win_1", ends_at: ENDS });
    page(createElement(ChatHeld, { held: [{ id: "hw_1", tool: "call_write", keep_going: { hours: 1 } }], token: "tok", onAnswered: () => {} }));
    await screen.findByRole("button", { name: "Extend" });
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });

  it("over the cap says why it can't start and offers only Cancel", async () => {
    server(null);
    page(createElement(ChatHeld, { held: [{ id: "hw_1", tool: "call_write", keep_going: { hours: null } }], token: "tok", onAnswered: () => {} }));
    await screen.findByText(/at most 4 hours/);
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Ends at /);
  });
});
