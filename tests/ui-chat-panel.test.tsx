// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The chat panel is the Chat page (web/src/views/chat-page.tsx) and its transcript dialog (chat-card.tsx).
const PAGE_MODULE = "../web/src/views/chat-page.js";
const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };

const CARD_MODULE = "../web/src/views/chat-card.js";
const { ChatCard, CHAT_CARD_TURNS, turnTitle } = (await import(/* @vite-ignore */ CARD_MODULE)) as {
  ChatCard: FunctionComponent;
  CHAT_CARD_TURNS: number;
  turnTitle: (preview: string | null | undefined, fallback: string) => string;
};

const REPLY = "Done.\n\n```ts\nconst a = 1;\n```";
const SLOW = { timeout: 5_000 };
const AT = "2026-11-27T10:00:00.000Z";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let writes: string[];

beforeEach(() => {
  writes = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => void writes.push(v) } });
  history.replaceState(null, "", "/app/chat");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") return json(200, { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: REPLY });
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

const ask = async (text: string) => {
  render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ChatPage)));
  fireEvent.change((await screen.findByLabelText("Your message")) as HTMLTextAreaElement, { target: { value: text } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
  fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
  await screen.findByRole("button", { name: "Copy reply" }, SLOW);
};

describe("ArrowUp in the composer", () => {
  it("in an empty box puts your newest message in for editing; with text it leaves the text alone", async () => {
    await ask("Fix it");
    const box = screen.getByLabelText("Your message") as HTMLTextAreaElement;
    fireEvent.keyDown(box, { key: "ArrowUp", shiftKey: true });
    expect(box.value).toBe("");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    await waitFor(() => expect(box.value).toBe("Fix it"));
    fireEvent.change(box, { target: { value: "Fix it now" } });
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box.value).toBe("Fix it now");
  });
});

describe("Copy in the chat panel", () => {
  it("Copy reply writes the stored reply and Copy your message the typed text", async () => {
    await ask("Fix it");
    fireEvent.click(screen.getByRole("button", { name: "Copy your message" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy reply" }));
    await waitFor(() => expect(writes).toEqual(["Fix it", REPLY]), SLOW);
    await waitFor(() => expect(document.querySelector('ol [aria-live="polite"]')?.textContent).toContain("Copied"));
  });

  it("every Copy is a ghost Button and Send is the one primary Button", async () => {
    await ask("Fix it");
    const copies = screen.getAllByRole("button", { name: /^Copy/ });
    expect(copies.length).toBeGreaterThanOrEqual(3);
    const send = screen.getByRole("button", { name: "Send" });
    for (const c of copies) expect(c.className).not.toBe(send.className);
    expect(within(document.body).getAllByRole("button", { name: "Send" })).toHaveLength(1);
  });

  it("adds no fetch of its own and reads and writes through the generated client", () => {
    for (const f of ["web/src/views/chat-conversation.ts", "web/src/views/chat-card.tsx"]) {
      const source = readFileSync(f, "utf8");
      expect(source).not.toMatch(/\bfetch\(/);
      expect(source).toContain('from "../api/generated.js"');
    }
    for (const f of ["web/src/views/chat-page.tsx", "web/src/views/chat-parts.tsx"]) expect(readFileSync(f, "utf8")).not.toMatch(/\bfetch\(/);
  });
});

// New chat, at the top of the list of recent chats (tests/ui-chat-recent.test.tsx); the empty page reads no chat.turns and no chat.transcript.
describe("New chat", () => {
  let sends: { session_id?: string; text: string }[];
  let calls: string[];

  beforeEach(() => {
    sends = [];
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      calls.push(`${u.pathname}${u.search}`);
      if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
      if (u.pathname === "/api/v1/chat/turns") return json(200, { turns: [] });
      if (u.pathname === "/api/v1/chats/recent") return json(200, { chats: [{ session_id: "cs_old", preview: "An older chat", last_at: AT }], total: 1 });
      if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") {
        const { stream: _stream, ...body } = JSON.parse(String(init.body)) as { stream?: boolean; session_id?: string; text: string };
        sends.push(body);
        return json(200, { turn_id: "ct_n", session_id: "cs_new", outcome: "answered", reply: "Fine." });
      }
      return json(404, { error: "Not found." });
    }));
  });

  const mount = () => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ChatPage)));
  const sendText = async (text: string) => {
    fireEvent.change(screen.getByLabelText("Your message"), { target: { value: text } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
    fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
  };

  it("shows the recent chats with no search field and only Remove on a row, and reads no chat.turns and no chat.transcript", async () => {
    mount();
    expect(await screen.findByText("What should we do?", {}, SLOW)).toBeTruthy();
    const list = screen.getByRole("navigation", { name: "Recent chats" });
    expect(await within(list).findByRole("link", { name: "An older chat" }, SLOW)).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(within(list.querySelector<HTMLElement>("[data-row-menu]")!).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Remove chat “An older chat”"]);
    expect(calls.filter((c) => /\/chat\/(turns|transcript)/.test(c))).toEqual([]);
  });

  it("New chat clears the messages, the typed text and the session", async () => {
    mount();
    await sendText("First");
    await screen.findByText("Fine.", {}, SLOW);
    fireEvent.change(screen.getByLabelText("Your message"), { target: { value: "draft" } });
    // From 1024px up New chat is the first control of the column of recent chats, and the page's only one.
    const newChat = screen.getByRole("button", { name: "New chat" });
    expect(within(screen.getByRole("navigation", { name: "Recent chats" })).getAllByRole("button")[0]).toBe(newChat);
    expect(newChat.className).toContain("border-border-strong"); // the secondary variant
    const actions = document.querySelector("[data-chat-actions]") as HTMLElement;
    expect(within(actions).queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("button", { name: "Copy conversation" })).toBeNull();
    expect(actions.querySelector("header, h1, h2")).toBeNull();
    expect(screen.queryByRole("button", { name: /^close/i })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).className).toContain("sr-only");
    fireEvent.click(newChat);
    await waitFor(() => expect(screen.queryByText("Fine.")).toBeNull(), SLOW);
    expect((screen.getByLabelText("Your message") as HTMLTextAreaElement).value).toBe("");
    sends.length = 0;
    await sendText("Hi");
    expect(sends[0]).toEqual({ text: "Hi" });
  });

  it("keeps the context-line rule in one place", () => {
    const rule = "(?:Open page|About item|Command)";
    for (const f of ["src/api/capabilities/chat.ts", "web/src/views/chat-card.tsx", "web/src/views/chat-page.tsx", "web/src/views/chat-conversation.ts", "web/src/views/chat-parts.tsx"]) {
      expect(readFileSync(f, "utf8")).not.toContain(rule);
    }
    expect(readFileSync("src/shared/chat-context.ts", "utf8")).toContain(rule);
    expect(readFileSync("src/api/capabilities/chat-items.ts", "utf8")).toContain("withoutContext(");
  });

  it("leaves the Chat Card's key and limit alone; the page reads no chat.turns", () => {
    const page = readFileSync("web/src/views/chat-conversation.ts", "utf8");
    expect(page).not.toContain("chatTurns");
    expect(page).not.toMatch(/"phase"/);
    expect(readFileSync("web/src/views/chat-card.tsx", "utf8")).toContain('queryKey: ["chat", "turns"], queryFn: () => chatTurns({ limit: CHAT_CARD_TURNS })');
  });
});

// The start screen: the mark, one line, the cards of chat.starters, and the line under the message box.
describe("the empty chat", () => {
  const ROWS = [
    { kind: "item", id: "wi_abc", title: "Read the repo", state: "needs_approval" },
    { kind: "suggestion", id: "sg_1", title: "Check the calendar every morning", state: "new" },
  ];
  let starters: Response;
  let mode: Record<string, unknown>;
  let sent: string[];
  let needsYou: number;

  beforeEach(() => {
    needsYou = 0;
    starters = json(200, { starters: ROWS });
    mode = { mode: "full", project: "shop", model: "haiku" };
    sent = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(url, "http://127.0.0.1");
      if (pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
      if (pathname === "/api/v1/chat/starters") return starters;
      if (pathname === "/api/v1/overview") return json(200, { needs_you: needsYou });
      if (pathname === "/api/v1/chat/mode") return json(200, mode);
      if (pathname === "/api/v1/chats/recent") return json(200, { chats: [], total: 0 });
      if (pathname === "/api/v1/chat/send") {
        sent.push((JSON.parse(String(init!.body)) as { text: string }).text);
        return json(200, { turn_id: "ct_s", session_id: "cs_s", outcome: "answered", reply: "Sure." });
      }
      return json(404, { error: "Not found." });
    }));
  });
  const mount = () => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ChatPage)));
  const cards = () => [...document.querySelectorAll("[data-action-card]")];

  it("shows the mark, the line and then one card per row; an item's card opens its page", async () => {
    mount();
    const item = await screen.findByRole("link", { name: "Plan to approve: Read the repo" }, SLOW);
    expect(item.getAttribute("href")).toBe("/app/items/wi_abc");
    expect(cards()).toHaveLength(2);
    const line = screen.getByText("What should we do?");
    expect(screen.getByTestId("brand-mark").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("What needs me today?")).toBeNull();
  });

  it("what waits on you comes first, under Needs you, whatever order the rows came in; each card says why it is here", async () => {
    const item = (id: string, state: string) => ({ kind: "item", id, title: `T ${id}`, state });
    starters = json(200, { starters: [item("run", "running"), ROWS[1], item("fail", "failed"), item("new", "no_such_state"), item("merge", "ready_to_merge")] });
    mount();
    const needs = await screen.findByRole("list", { name: "Needs you" }, SLOW);
    const rest = screen.getByRole("list", { name: "Also worth a look" });
    const says = (list: HTMLElement) => [...list.querySelectorAll("[data-action-card]")].map((c) => [...c.querySelectorAll("span.block, span.line-clamp-2")].map((s) => s.textContent));
    expect(says(needs)).toEqual([["T fail", "Failed, needs a look"], ["T merge", "Waiting for your merge"]]);
    expect(says(rest)).toEqual([["T run", "Building now"], ["Check the calendar every morning", "Suggestion"], ["T new", "no such state"]]);
    expect(needs.compareDocumentPosition(rest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  const waiting = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: "item", id: `wi_${i}`, title: `T ${i}`, state: "failed" }));

  it("the Needs you title links to the Tasks page with the real total when more wait than the cards show", async () => {
    needsYou = 9;
    starters = json(200, { starters: waiting(2) });
    mount();
    const link = await screen.findByRole("link", { name: "See all 9" }, SLOW);
    expect(link.getAttribute("href")).toBe("/app/tasks");
  });

  it("no link when every item that needs you is a card", async () => {
    needsYou = 2;
    starters = json(200, { starters: waiting(2) });
    mount();
    await screen.findByRole("list", { name: "Needs you" }, SLOW);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/See all/)).toBeNull();
  });

  it("a total above zero with no card under Needs you still shows the title and its link", async () => {
    needsYou = 3;
    starters = json(200, { starters: [{ kind: "item", id: "wi_r", title: "Read", state: "running" }] });
    mount();
    expect((await screen.findByRole("link", { name: "See all 3" }, SLOW)).getAttribute("href")).toBe("/app/tasks");
    expect(screen.getByText("Needs you")).toBeTruthy();
  });

  it("with no owner card and a total above zero the other cards sit under Also worth a look, never untitled under Needs you", async () => {
    needsYou = 1;
    starters = json(200, { starters: [{ kind: "item", id: "wi_q", title: "Queued", state: "queued", reason_code: "paused_model_credential" }] });
    mount();
    const rest = await screen.findByRole("list", { name: "Also worth a look" }, SLOW);
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(rest.textContent).toBe("QueuedWaiting for a model credential");
  });

  it("a queued item with another reason keeps Waiting its turn", async () => {
    starters = json(200, { starters: [{ kind: "item", id: "wi_q", title: "Queued", state: "queued", reason_code: null }] });
    mount();
    expect((await screen.findByRole("list", { name: "Things to start from" }, SLOW)).textContent).toBe("QueuedWaiting its turn");
  });

  it("a model credential need is a card under Needs you that opens the credential dialog; another system need links to Tasks", async () => {
    needsYou = 2;
    starters = json(200, { starters: [
      { kind: "system", id: "model_credential", title: "Add a model credential", state: "model_credential" },
      { kind: "system", id: "alarm", title: "An alarm is open", state: "alarm" },
    ] });
    mount();
    const needs = await screen.findByRole("list", { name: "Needs you" }, SLOW);
    expect(needs.querySelectorAll("[data-action-card]")).toHaveLength(2);
    expect(screen.getByRole("link", { name: /An alarm is open/ }).getAttribute("href")).toBe("/app/tasks");
    fireEvent.click(screen.getByRole("button", { name: /Add a model credential/ }));
    await screen.findByRole("dialog", {}, SLOW);
  });

  describe("the message box's focus", () => {
    it.each([[true, true], [false, false]])("with a fine pointer = %s the field has the focus = %s", async (fine, focused) => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: fine && query === "(pointer: fine)", media: query }));
      mount();
      const field = await screen.findByLabelText("Your message", {}, SLOW);
      expect(document.activeElement === field).toBe(focused);
    });
  });

  it("with nothing waiting on you there is no Needs you group and no group title", async () => {
    starters = json(200, { starters: [{ kind: "item", id: "wi_r", title: "Read", state: "running" }] });
    mount();
    expect((await screen.findByRole("list", { name: "Things to start from" }, SLOW)).textContent).toBe("ReadBuilding now");
    expect(screen.queryByText("Needs you")).toBeNull();
    expect(screen.queryByText("Also worth a look")).toBeNull();
  });

  it("a suggestion's card sends its title as the message", async () => {
    mount();
    const card = (await screen.findByRole("button", { name: "Suggestion: Check the calendar every morning" }, SLOW)) as HTMLButtonElement;
    await waitFor(() => expect(card.disabled).toBe(false), SLOW);
    fireEvent.click(card);
    await screen.findByText("Sure.", {}, SLOW);
    expect(sent).toEqual(["Check the calendar every morning"]);
    expect(cards()).toHaveLength(0);
  });

  it.each([["no rows", () => json(200, { starters: [] })], ["a failed read", () => json(500, { error: "x" })]])("with %s shows the line alone, no card, list or error", async (_name, answer) => {
    starters = answer();
    mount();
    await waitFor(() => expect(document.querySelector("[data-action-card-place]")).toBeNull(), SLOW);
    expect(screen.getByText("What should we do?")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Things to start from" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the message box has its hint, and the project and the model under it; a name with no value is left out", async () => {
    mount();
    expect(screen.getByPlaceholderText("Ask, or type / for commands, @ for a task")).toBe(screen.getByLabelText("Your message"));
    const context = () => document.querySelector("[data-chat-context]")?.textContent;
    await waitFor(() => expect(context()).toBe("shop · Haiku"), SLOW);
    cleanup();
    mode = { mode: "full", project: "shop" };
    mount();
    await waitFor(() => expect(context()).toBe("shop"), SLOW);
    cleanup();
    mode = { mode: "full" };
    mount();
    await waitFor(() => expect(document.querySelector("[data-chat-mode]")).not.toBeNull(), SLOW);
    expect(context()).toBeUndefined();
  });

  it("hides the key hint on a device with no hover pointer, and keeps the project and model line", async () => {
    mount();
    await waitFor(() => expect(document.querySelector("[data-chat-context]")?.textContent).toBe("shop · Haiku"), SLOW);
    const keys = screen.getByText("Enter sends, Shift+Enter starts a new line. Escape stops an answer.");
    expect(keys.className.split(" ")).toContain("[@media(hover:none)]:hidden");
    expect(document.querySelector("[data-chat-context]")?.className).not.toContain("hover:none");
  });

  it("shows its state word and the hint as text on a device with no hover pointer", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes("hover: none") || q.includes("hover:none"), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
    try {
      mount();
      await waitFor(() => expect(document.querySelector("[data-chat-memory]")).not.toBeNull(), SLOW);
      const chip = document.querySelector("[data-chat-memory]")!;
      expect(chip.textContent).toBe("Use my rules and decisions: On");
      expect(chip.getAttribute("title")).toBeNull();
      expect(screen.getByText("On: each answer also knows the factory's rules and your last decisions. Off: it knows neither.")).toBeTruthy();
      fireEvent.click(chip);
      expect(chip.textContent).toBe("Use my rules and decisions: Off");
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("Chat Card rows", () => {
  it("reads 50 turns", () => {
    expect(CHAT_CARD_TURNS).toBe(50);
  });

  it("titles a row by its first question, cut to 60 characters with an ellipsis, else by the time", () => {
    expect(turnTitle("What failed?", "3 min ago")).toBe("What failed?");
    expect(turnTitle("x".repeat(60), "3 min ago")).toBe("x".repeat(60));
    expect(turnTitle("x".repeat(61), "3 min ago")).toBe(`${"x".repeat(60)}…`);
    expect(turnTitle(null, "3 min ago")).toBe("3 min ago");
    expect(turnTitle("  ", "3 min ago")).toBe("3 min ago");
  });

  it("shows the title and keeps the Transcript button", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/chat/turns") {
        return json(200, { turns: [{ turn_id: "ct_1", session_id: "cs_1", status: "answered", reason: null, preview: "What needs me today?", created_at: AT }] });
      }
      return json(404, { error: "Not found." });
    }));
    render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ChatCard)));
    expect(await screen.findByText("What needs me today?", {}, SLOW)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Transcript" })).toBeTruthy();
  });
});

// A write the chat held for the owner's Confirm (chat.send's held): Cancel and Confirm under the reply, through chat.held.
describe("a held desktop run under the reply", () => {
  const HELD = "hw_0123456789abcdef0123456789abcdef";
  let answers: unknown[];

  beforeEach(() => {
    answers = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
      if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") {
        return json(200, { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "The desktop run is held, not started. Press Confirm to run it.", held: [{ id: HELD, tool: "computer_goal", summary: "Open Chrome and load the extension" }] });
      }
      if (u.pathname === "/api/v1/chat/held" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { answer: string };
        answers.push(body);
        return json(200, { state: body.answer === "confirm" ? "confirmed" : "cancelled" });
      }
      if (u.pathname === "/api/v1/computer/progress" && u.searchParams.get("held_id") === HELD) {
        return json(200, { status: "running", steps: [{ step: 1, at: AT, words: "Clicked the Load unpacked button", screenshot: false }], result: null, end_screenshot: false });
      }
      if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
      return json(404, { error: "Not found." });
    }));
  });

  it("shows Cancel and Confirm under the reply, and never the held write's id", async () => {
    await ask("Open Chrome and load the extension");
    const held = document.querySelector("[data-chat-held]") as HTMLElement;
    expect(within(held).getByText(/Run this on your desktop\? “Open Chrome and load the extension”/)).toBeTruthy();
    expect(within(held).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Confirm"]);
    expect(within(held).getByRole("button", { name: "Confirm" }).className).toContain("bg-accent");
    expect(document.body.textContent).not.toContain("hw_");
  });

  it("Confirm sends the confirm for that held write, the reply says it started and shows the run's steps under it", async () => {
    await ask("Open Chrome and load the extension");
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Confirmed. It starts in a moment.", {}, SLOW);
    expect(await screen.findByText("Clicked the Load unpacked button", {}, SLOW)).toBeTruthy();
    expect(answers).toEqual([{ id: HELD, answer: "confirm" }]);
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("Cancel sends only a cancel, so nothing runs, and the reply says so", async () => {
    await ask("Open Chrome and load the extension");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Cancelled. Nothing ran.", {}, SLOW);
    expect(answers).toEqual([{ id: HELD, answer: "cancel" }]);
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });
});

// A failed turn that stopped on too_many_steps or model_cut_off keeps its turn_id: Continue (chat.continue) sits beside Try again.
describe("Continue on a failed turn", () => {
  let continues: unknown[];
  const stub = (reason: string) => {
    continues = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:owner", actor_source: "environment" });
      if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") return json(200, { turn_id: "ct_stopped", session_id: "cs_1", outcome: reason === "withheld" ? "refused" : "failed", reason });
      if (u.pathname === "/api/v1/chat/continue" && init?.method === "POST") {
        continues.push(JSON.parse(String(init.body)));
        return json(200, { turn_id: "ct_stopped", session_id: "cs_1", outcome: "answered", reply: "Finished the job." });
      }
      if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 0, items: [], facets: {}, counts: {} });
      return json(404, { error: "Not found." });
    }));
  };
  const send = async () => {
    render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ChatPage)));
    fireEvent.change((await screen.findByLabelText("Your message")) as HTMLTextAreaElement, { target: { value: "Do the long job" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false), SLOW);
    fireEvent.keyDown(screen.getByLabelText("Your message"), { key: "Enter" });
    await screen.findByRole("button", { name: "Try again" }, SLOW);
  };

  it("shows Continue beside Try again; clicking posts the turn_id and shows the reply", async () => {
    stub("too_many_steps");
    await send();
    const row = document.querySelector("[data-send-error]") as HTMLElement;
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Try again", "Continue"]);
    fireEvent.click(within(row).getByRole("button", { name: "Continue" }));
    await screen.findByText("Finished the job.", {}, SLOW);
    expect(continues).toEqual([{ turn_id: "ct_stopped" }]);
    expect(document.querySelector("[data-send-error]")).toBeNull();
  });

  it("shows no Continue for a refused turn", async () => {
    stub("withheld");
    await send();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("labels the button Continue and keeps Continue your last chat on an empty page", async () => {
    stub("model_cut_off");
    render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ChatPage)));
    await screen.findByLabelText("Your message");
    const { t } = (await import("../web/src/i18n/index.js")) as { t: (k: string) => string };
    expect(t("chat.continueTurn")).toBe("Continue");
    expect(t("chat.continue")).toBe("Continue your last chat");
  });
});
