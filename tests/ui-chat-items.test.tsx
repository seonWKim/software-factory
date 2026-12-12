// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Item cards under a chat reply (design 09-dashboard-chat-replies): one card per item, one bulk card, and no send before a click.
const PAGE_MODULE = "../web/src/views/chat-page.js";
const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };

const AT = "2026-12-12T10:00:00.000Z";
const SLOW = { timeout: 5_000 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cmd = (name: string, allowed = true) => ({ name, allowed, reason: null });
const why = (code: string) => ({ code, reason_code: code, params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null });

let reply: Record<string, unknown>;
let commandCalls: { item: string; command: string }[];

beforeEach(() => {
  commandCalls = [];
  history.replaceState(null, "", "/app/chat");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") return json(200, { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", ...reply });
    if (u.pathname === "/api/v1/chat/command" && init?.method === "POST") {
      commandCalls.push(JSON.parse(String(init.body)));
      return json(200, { seq: 1, command: "x", outcome: "applied" });
    }
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function ask(text: string) {
  render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ChatPage)));
  fireEvent.change((await screen.findByLabelText("Your message")) as HTMLTextAreaElement, { target: { value: text } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
  fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
}

describe("item cards in a chat reply", () => {
  it("shows one card per item with its buttons, and no /approve text", async () => {
    reply = {
      reply: "Two items need you.",
      items: {
        cards: [
          { id: "wi_1", title: "Fix login", why: why("spec_pending"), in_short: "AS-IS → TO-BE", evidence: null, commands: [cmd("approve"), cmd("reject"), cmd("revise", false)] },
          { id: "wi_2", title: "Add export", why: why("pr_ready"), in_short: null, evidence: null, commands: [cmd("merge")] },
        ],
      },
    };
    await ask("What needs me today?");
    const cards = await waitFor(() => {
      const found = document.querySelectorAll("[data-chat-item-card]");
      expect(found).toHaveLength(2);
      return [...found] as HTMLElement[];
    }, SLOW);
    expect(within(cards[0]!).getByText("Fix login")).toBeTruthy();
    expect(within(cards[0]!).getByRole("button", { name: /approve/i }).getAttribute("data-action")).toBe("approve");
    expect((within(cards[0]!).getByRole("button", { name: /revise/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(cards[1]!).getByRole("button", { name: /merge/i })).toBeTruthy();
    expect(document.body.textContent).not.toContain("/approve");
    expect(commandCalls).toEqual([]);
  });

  it("sends items.command only on a click, for that item", async () => {
    reply = { reply: "One item.", items: { cards: [{ id: "wi_1", title: "Fix login", why: why("spec_pending"), in_short: null, evidence: null, commands: [cmd("approve")] }] } };
    await ask("What needs me today?");
    const button = await screen.findByRole("button", { name: /approve/i }, SLOW);
    expect(commandCalls).toEqual([]);
    fireEvent.click(button);
    await waitFor(() => expect(commandCalls).toEqual([{ item: "wi_1", command: "approve" }]), SLOW);
  });

  it("answers a bulk request with one card, a row per item and one Merge action held until the click", async () => {
    reply = {
      reply: "Three items wait to merge.",
      items: { cards: [], bulk: { command: "merge", rows: ["a", "b", "c"].map((n) => ({ id: `wi_${n}`, title: `Item ${n}`, why: why("pr_ready") })) } },
    };
    await ask("Which items are waiting to merge?");
    const bulk = await waitFor(() => {
      const found = document.querySelector("[data-chat-bulk-card]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    }, SLOW);
    expect(bulk.querySelectorAll("[data-bulk-row]")).toHaveLength(3);
    const buttons = within(bulk).getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toMatch(/merge\s*3/i);
    expect(commandCalls).toEqual([]);
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(commandCalls).toEqual(["a", "b", "c"].map((n) => ({ item: `wi_${n}`, command: "merge" }))), SLOW);
  });
});
