// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A reply's item cards (design 09-dashboard-chat-replies): one, several and the merge card with its reason once, live and on reopen.
const PAGE_MODULE = "../web/src/views/chat-page.js";
const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };

const AT = "2026-12-14T10:00:00.000Z";
const SLOW = { timeout: 5_000 };
const MERGE_REASON = "Ready to merge: waiting for a person to merge the PR";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cmd = (name: string) => ({ name, allowed: true, reason: null });
const why = (code: string) => ({ code, reason_code: code, params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null });
const card = (id: string, title: string) => ({ id, title, why: why("spec_pending"), in_short: null, evidence: null, commands: [cmd("approve")] });
const bulk = { command: "merge", rows: ["a", "b", "c"].map((n) => ({ id: `wi_${n}`, title: `Item ${n}`, why: why("merge_pending") })) };

/** What chat.send answers (live) and chat.transcript stores (reopen). */
let items: Record<string, unknown>;

beforeEach(() => {
  history.replaceState(null, "", "/app/chat");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") return json(200, { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "Here.", items });
    if (u.pathname === "/api/v1/chats/recent") return json(200, { chats: [{ session_id: "cs_old", preview: "What needs me?", last_at: AT }], total: 1 });
    if (u.pathname === "/api/v1/chat/transcript") {
      return json(200, { messages: [{ seq: 0, role: "user", content: "What needs me?" }, { seq: 1, role: "assistant", content: "Here.", items }, { seq: 2, role: "user", content: "Thanks" }, { seq: 3, role: "assistant", content: "Welcome." }] });
    }
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const page = () => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ChatPage)));

async function ask() {
  page();
  fireEvent.change((await screen.findByLabelText("Your message")) as HTMLTextAreaElement, { target: { value: "What needs me?" } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
  fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
}

async function reopen() {
  page();
  fireEvent.click(await screen.findByRole("button", { name: "Continue your last chat" }, SLOW));
  await screen.findByText("Welcome.", {}, SLOW);
}

const cardsOf = () => [...document.querySelectorAll<HTMLElement>("[data-chat-item-card]")];

describe("a reply's item cards", () => {
  it("draws one card with its title, reason and button", async () => {
    items = { cards: [card("wi_1", "Fix login")] };
    await ask();
    await waitFor(() => expect(cardsOf()).toHaveLength(1), SLOW);
    const one = cardsOf()[0]!;
    expect(within(one).getByText("Fix login")).toBeTruthy();
    expect(one.textContent).toContain("Waiting for a person to approve the plan");
    expect(within(one).getByRole("button", { name: /approve/i })).toBeTruthy();
  });

  it("draws a card for each of several items", async () => {
    items = { cards: [card("wi_1", "Fix login"), card("wi_2", "Add export")] };
    await ask();
    await waitFor(() => expect(cardsOf()).toHaveLength(2), SLOW);
    expect(cardsOf().map((c) => c.textContent)).toEqual([expect.stringContaining("Fix login"), expect.stringContaining("Add export")]);
  });

  it("shows the merge card's reason once above its rows, and the rows' titles only", async () => {
    items = { cards: [], bulk };
    await ask();
    const el = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-chat-bulk-card]");
      expect(found).not.toBeNull();
      return found!;
    }, SLOW);
    expect(el.textContent!.split(MERGE_REASON)).toHaveLength(2);
    const rows = [...el.querySelectorAll("[data-bulk-row]")];
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.textContent).not.toContain(MERGE_REASON);
    expect(el.textContent!.indexOf(MERGE_REASON)).toBeLessThan(el.textContent!.indexOf("Item a"));
  });

  it("rebuilds the cards of a reopened chat from the transcript's items, under their own reply", async () => {
    items = { cards: [card("wi_1", "Fix login")], bulk };
    await reopen();
    expect(cardsOf()).toHaveLength(1);
    expect(document.querySelectorAll("[data-chat-bulk-card]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-chat-items]")).toHaveLength(1);
  });
});
