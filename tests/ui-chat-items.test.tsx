// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../web/src/i18n/en.js";

// Item cards under a chat reply (design 09-dashboard-chat-replies): one card per item, one bulk card, and no send before a click.
const PAGE_MODULE = "../web/src/views/chat-page.js";
const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };

const AT = "2026-12-12T10:00:00.000Z";
const SLOW = { timeout: 5_000 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cmd = (name: string, allowed = true) => ({ name, allowed, reason: null });
const why = (code: string) => ({ code, reason_code: code, params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null });

let reply: Record<string, unknown>;
let commandCalls: { item: string; command: string; note?: string }[];
/** The items whose command the faked server refuses. */
let refuse: string[];
/** The controller's later answer per item (undefined: the command is applied at once); null means it applied the command. */
let later: Record<string, string | null>;

beforeEach(() => {
  commandCalls = [];
  refuse = [];
  later = {};
  history.replaceState(null, "", "/app/chat");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") return json(200, { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", ...reply });
    if (u.pathname === "/api/v1/chat/command" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as (typeof commandCalls)[number];
      commandCalls.push(body);
      if (refuse.includes(body.item)) return json(200, { seq: 1, command: body.command, outcome: "refused", refusal: "1 conflicting file", refusal_code: "merge" });
      return json(200, { seq: 1, command: body.command, ...(body.item in later ? { outcome: "queued" } : { outcome: "applied" }) });
    }
    const asked = /^\/api\/v1\/items\/(.+)$/.exec(u.pathname)?.[1];
    if (asked !== undefined && asked in later) return json(200, { item: { id: asked }, replies: [{ seq: 1, command: "x", created_at: AT, handled_at: AT, refusal: later[asked], refusal_code: later[asked] === null ? null : /^`\/merge`/.test(later[asked]!) ? "merge" : "over_cap_note" }] });
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function ask(text: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const show = () => render(createElement(QueryClientProvider, { client }, createElement(ChatPage)));
  const { unmount } = show();
  fireEvent.change((await screen.findByLabelText("Your message")) as HTMLTextAreaElement, { target: { value: text } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
  fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
  return { unmount, show };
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

  const bulkReply = (cards: unknown[] = []) => ({
    reply: "Three wait to merge.",
    items: { cards, bulk: { command: "merge", rows: ["a", "b", "c"].map((n) => ({ id: `wi_${n}`, title: `Item ${n}`, why: why("merge_pending") })) } },
  });
  const el = (selector: string) => waitFor(() => {
    const found = document.querySelector<HTMLElement>(selector);
    expect(found).not.toBeNull();
    return found!;
  }, SLOW);

  it("a refused row says why and the others still merge; the button then covers only what is left", async () => {
    reply = bulkReply();
    refuse = ["wi_a"];
    await ask("Merge the passing ones");
    const bulk = await el("[data-chat-bulk-card]");
    fireEvent.click(within(bulk).getByRole("button", { name: "Merge 3" }));
    const again = await within(bulk).findByRole("button", { name: "Merge 1" }, SLOW);
    const row = (id: string) => bulk.querySelector(`[data-bulk-row="${id}"]`)!.textContent;
    expect(commandCalls.map((c) => c.item)).toEqual(["wi_a", "wi_b", "wi_c"]);
    expect(row("wi_a")).toContain(`${en["refusal.merge"]}: 1 conflicting file`);
    expect(row("wi_b")).toContain("Merging…");
    expect(row("wi_c")).toContain("Merging…");
    refuse = [];
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false), SLOW);
    fireEvent.click(again);
    await waitFor(() => expect(within(bulk).queryByRole("button")).toBeNull(), SLOW);
    expect(commandCalls.slice(3).map((c) => c.item)).toEqual(["wi_a"]);
  });

  it("a plan that changes nothing here says so on its card, with Reject the main button", async () => {
    const commands = ["reject", "revise"].map((n) => ({ ...cmd(n), changes_nothing: true }));
    reply = { reply: "One plan needs you.", items: { cards: [{ id: "wi_1", title: "Fix login", why: why("spec_pending"), in_short: "Nothing to do.", evidence: null, commands }] } };
    await ask("What needs me today?");
    const card = await el("[data-chat-item-card]");
    expect(card.querySelector("[data-decision-question]")!.textContent).toBe("This plan changes nothing here. Reject it to close it, or revise it to get a different plan.");
    const buttons = within(card).getAllByRole("button").filter((b) => b.dataset.action);
    expect(buttons.map((b) => [b.dataset.action, b.className.includes("bg-accent")])).toEqual([["reject", true], ["revise", false]]);
  });

  it("a command the controller refuses later ends as the refusal on its card, with the buttons back", async () => {
    reply = { reply: "Fix login needs you.", items: { cards: [{ id: "wi_1", title: "Fix login", why: why("failed_implement"), in_short: null, evidence: null, commands: [cmd("retry")] }] } };
    later = { wi_1: "`/retry` was not applied: the change is over its size limit." };
    await ask("What needs me today?");
    const card = await el("[data-chat-item-card]");
    fireEvent.click(within(card).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(card.textContent).toContain(en["refusal.over_cap_note"]), SLOW);
    expect(within(card).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(card.querySelector("[data-decision-result]")).toBeNull();
  });

  it("a merge refused later says why on its row and can be sent again; one the controller took stays Merging…", async () => {
    reply = bulkReply();
    later = { wi_a: "`/merge` was not applied: a check failed.", wi_b: null };
    await ask("Merge the passing ones");
    const bulk = await el("[data-chat-bulk-card]");
    fireEvent.click(within(bulk).getByRole("button", { name: "Merge 3" }));
    await within(bulk).findByRole("button", { name: "Merge 1" }, SLOW);
    const row = (id: string) => bulk.querySelector(`[data-bulk-row="${id}"]`)!.textContent;
    expect(row("wi_a")).toContain(`${en["refusal.merge"]}: /merge was not applied: a check failed.`);
    expect(row("wi_b")).toContain("Merging…");
  });

  it("Reject asks for its reason first and sends it; the sent card has no buttons left, also after a visit to another page", async () => {
    reply = { reply: "Fix login needs you.", items: { cards: [{ id: "wi_1", title: "Fix login", why: why("spec_pending"), in_short: null, evidence: null, commands: [cmd("reject"), cmd("approve")] }] } };
    const { unmount, show } = await ask("What needs me today?");
    const card = await el("[data-chat-item-card]");
    expect(within(card).getAllByRole("button").map((b) => b.getAttribute("data-action"))).toEqual(["approve", "reject"]);
    fireEvent.click(within(card).getByRole("button", { name: "Reject" }));
    expect(commandCalls).toEqual([]);
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Not needed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm reject" }));
    await waitFor(() => expect(commandCalls).toEqual([{ item: "wi_1", command: "reject", note: "Not needed" }]), SLOW);
    await waitFor(() => expect(within(card).queryByRole("button")).toBeNull(), SLOW);
    unmount();
    show();
    expect(within(await el("[data-chat-item-card]")).queryByRole("button")).toBeNull();
  });

  it("a command that allows an asked path sends that path", async () => {
    reply = { reply: "One asks.", items: { cards: [{ id: "wi_1", title: "Fix login", why: why("agent_needs_human"), in_short: null, evidence: null, commands: [{ ...cmd("retry"), paths: ["src/a.ts"] }] }] } };
    await ask("What needs me today?");
    fireEvent.click(within(await el("[data-chat-item-card]")).getByRole("button"));
    await waitFor(() => expect(commandCalls).toEqual([{ item: "wi_1", command: "retry", note: "+paths src/a.ts" }]), SLOW);
  });
});
