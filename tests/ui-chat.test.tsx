// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tsconfig.test.json checks this file without JSX, so the components are built with createElement and their .tsx
// modules are loaded by specifiers the node check skips (as tests/ui-calendar-page.test.tsx does).
const APP_MODULE = "../web/src/App.js";
const PAGE_MODULE = "../web/src/views/chat-page.js";
const PAGES_MODULE = "../web/src/views/pages.js";
const { App } = (await import(/* @vite-ignore */ APP_MODULE)) as { App: FunctionComponent };
const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };
const { RunnersTab } = (await import(/* @vite-ignore */ PAGES_MODULE)) as { RunnersTab: FunctionComponent };

// The Chat page and the Runners tab's Chat Card (design 09-dashboard-chat) over a faked server that answers the
// generated client's routes: chat.send, chat.turns, chat.transcript and the items list.

const TOKEN = "tok_chat";
const SLOW = { timeout: 5_000 };
const AT = "2026-11-26T10:00:00.000Z";
const ITEM = "wi_item_abc123";
const REPLY = "This is a build task.\n\n```diff\n- old line\n+ new line\n```\n\n| Name | State |\n|---|---|\n| Alpha | Running |";

let sends: { token: string | null; body: { session_id?: string; text: string; images?: { name: string; data: string }[] } }[];
let turns: Record<string, unknown>[];
let sendStatus: number;
let sendBody: Record<string, unknown>;
let fetched: string[];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const item = { id: ITEM, title: "Add a chat panel", state_label: "Running", stage: "implement" };

beforeEach(() => {
  sends = [];
  fetched = [];
  sendStatus = 200;
  sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: REPLY };
  turns = [
    { turn_id: "ct_run", session_id: "cs_run", status: "running", reason: null, created_at: AT, finished_at: null },
    { turn_id: "ct_ok", session_id: "cs_ok", status: "answered", reason: null, created_at: AT, finished_at: AT },
    { turn_id: "ct_held", session_id: "cs_held", status: "refused", reason: "withheld", created_at: AT, finished_at: AT },
  ];
  history.replaceState(null, "", "/app/");
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    fetched.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: TOKEN, commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") {
      const { stream, ...body } = JSON.parse(String(init.body)) as { stream?: boolean };
      expect(stream).toBe(true);
      sends.push({ token: new Headers(init.headers).get("x-csrf-token"), body: body as (typeof sends)[number]["body"] });
      return json(sendStatus, sendBody);
    }
    if (u.pathname === "/api/v1/chat/turns") return json(200, { turns });
    if (u.pathname === "/api/v1/chat/transcript") {
      return json(200, { messages: [
        { seq: 0, role: "user", content: `About item: “Add a chat panel”, state Running, stage implement.\n\nWhat is this?` },
        { seq: 1, role: "assistant", content: "A build task." },
      ] });
    }
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 1, items: [item], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wrap = (child: ReturnType<typeof createElement>, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) =>
  createElement(QueryClientProvider, { client }, child);
/** The Chat page alone, at /app/chat (with `?item=` when `item` is given). */
const page = (item?: string) => {
  history.replaceState(null, "", item === undefined ? "/app/chat" : `/app/chat?item=${encodeURIComponent(item)}`);
  return render(wrap(createElement(ChatPage)));
};
const field = async () => (await screen.findByLabelText("Your message")) as HTMLTextAreaElement;
const sendButton = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
/** Types `text` and presses Enter, once the session's token is in. */
const ask = async (text: string) => {
  fireEvent.change(await field(), { target: { value: text } });
  await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
  fireEvent.keyDown(await field(), { key: "Enter" });
};
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
const png = (name: string, size?: number) => new File([size === undefined ? new Uint8Array(PNG) : new Uint8Array(size)], name, { type: "image/png" });
const b64 = btoa(String.fromCharCode(...PNG));
const form = async () => (await field()).closest("form")!;
const picker = async () => (await form()).querySelector<HTMLInputElement>("[data-file-picker]")!;

describe("Chat is a page of its own", () => {
  it("the sidebar's Tasks block has a Chat entry that opens the Chat page", async () => {
    render(wrap(createElement(App)));
    const tasks = screen.getByRole("navigation", { name: "Tasks" });
    const link = within(tasks).getByRole("link", { name: "Chat" });
    expect(link.getAttribute("href")).toBe("/app/chat");
    fireEvent.click(link);
    expect(location.pathname).toBe("/app/chat");
    // The page draws no "Chat" title (owner, 2026-11-28); its h1 is only for screen readers.
    expect((await screen.findByRole("heading", { level: 1, name: "Chat" })).className).toContain("sr-only");
    expect(document.querySelector("main header")).toBeNull();
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(screen.getByLabelText("Your message").tagName).toBe("TEXTAREA");
  });

  it("the top bar has no chat toggle and there is no chat side panel", async () => {
    history.replaceState(null, "", "/app/tasks");
    render(wrap(createElement(App)));
    const header = document.querySelector("header") as HTMLElement;
    expect(within(header).queryByRole("button", { name: "Chat" })).toBeNull();
    expect(document.querySelector("[data-chat-panel]")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Chat" })).toBeNull();
    expect(readFileSync("web/src/App.tsx", "utf8")).not.toMatch(/ChatPanel|chatOpen/);
  });

  it("keeps the conversation when the owner goes to another page and comes back", async () => {
    history.replaceState(null, "", "/app/chat");
    render(wrap(createElement(App)));
    await ask("What is this?");
    await screen.findByText("This is a build task.", {}, SLOW);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Tasks" })).getByRole("link", { name: "Tasks" }));
    await waitFor(() => expect(screen.queryByText("This is a build task.")).toBeNull());
    fireEvent.click(within(screen.getByRole("navigation", { name: "Tasks" })).getByRole("link", { name: "Chat" }));
    expect(await screen.findByText("This is a build task.")).toBeTruthy();
    expect(screen.getByText("What is this?")).toBeTruthy();
  });
});

describe("the unsent draft", () => {
  const tasksLink = () => within(screen.getByRole("navigation", { name: "Tasks" })).getByRole("link", { name: "Tasks" });
  const chatLink = () => within(screen.getByRole("navigation", { name: "Tasks" })).getByRole("link", { name: "Chat" });
  const cachedDraft = (c: QueryClient) => (c.getQueryData(["chat", "conversation"]) as { draft?: string } | undefined)?.draft ?? "";
  const open = (c: QueryClient) => {
    history.replaceState(null, "", "/app/chat");
    return render(wrap(createElement(App), c));
  };

  it("is kept in the cached conversation when the owner goes to another page and comes back", async () => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    open(c);
    fireEvent.change(await field(), { target: { value: "half a thought" } });
    expect(cachedDraft(c)).toBe("half a thought");
    fireEvent.click(tasksLink());
    await waitFor(() => expect(screen.queryByLabelText("Your message")).toBeNull());
    fireEvent.click(chatLink());
    expect((await field()).value).toBe("half a thought");
  });

  it("is emptied by Send, in the composer and in the cache", async () => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    open(c);
    await ask("Hello");
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    await waitFor(() => expect(cachedDraft(c)).toBe(""));
    await waitFor(async () => expect((await field()).value).toBe(""));
  });

  it("is emptied by New chat, in the composer and in the cache", async () => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    open(c);
    fireEvent.change(await field(), { target: { value: "not sent" } });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(cachedDraft(c)).toBe(""));
    await waitFor(async () => expect((await field()).value).toBe(""));
  });

  it("is empty after a reload, and is not written to browser storage", async () => {
    open(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    fireEvent.change(await field(), { target: { value: "lost on reload" } });
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("lost on reload");
    cleanup();
    open(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    expect((await field()).value).toBe("");
  });
});

describe("the composer", () => {
  it("Enter sends; Shift+Enter and an IME's Enter do not", async () => {
    page();
    const box = await field();
    fireEvent.change(box, { target: { value: "First line" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    expect(fireEvent.keyDown(box, { key: "Enter", shiftKey: true })).toBe(true);
    // Composing Korean: Enter ends the composition only.
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(sends).toHaveLength(0);
    expect(box.value).toBe("First line");
    // Enter's default (a new line) is held back when it sends.
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    expect(sends[0]!.body.text).toBe("First line");
    expect(box.value).toBe("");
  });

  it("the send button sits inside the composer and is disabled while empty and while an answer is on its way", async () => {
    let answer: (r: Response) => void = () => {};
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) =>
      String(url).includes("/api/v1/chat/send") ? new Promise<Response>((r) => { answer = r; }) : base(url, init)));
    page();
    const box = await field();
    expect(box.parentElement!.contains(sendButton())).toBe(true);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(box, { target: { value: "   " } });
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(box, { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    // While it waits: the answering mark in the reply's place, and the button stays off even with new text typed.
    expect((await screen.findByRole("status")).textContent).toContain("Thinking…");
    fireEvent.change(box, { target: { value: "Next" } });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    answer(json(200, sendBody));
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(sendButton().disabled).toBe(false);
  });
});

describe("Stop and the elapsed line", () => {
  /** A chat.send that never answers on its own; `signals` holds the AbortSignal of each. */
  const hang = () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send")) return base(url, init);
      signals.push(init?.signal);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }));
    return signals;
  };

  it("Stop aborts the request, ends the wait, says so in the conversation and brings Send back", async () => {
    const signals = hang();
    page();
    const box = await field();
    fireEvent.change(box, { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await screen.findByText("Stopped. The chat may still finish its answer; it is not shown here.", {}, SLOW);
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(sendButton()).toBeTruthy();
    expect(screen.queryByText("Chat may not show")).toBeNull();
  });

  it("Stop before the request starts sends nothing", async () => {
    history.replaceState(null, "", `/app/chat?item=${ITEM}`);
    let release: (r: Response) => void = () => {};
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) =>
      new URL(url, "http://127.0.0.1").pathname === "/api/v1/items" ? new Promise<Response>((r) => { release = r; }) : base(url, init)));
    render(wrap(createElement(ChatPage)));
    const box = await field();
    fireEvent.change(box, { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    release(json(200, { as_of: AT, total: 1, items: [item], facets: {}, counts: {} }));
    await screen.findByText(/^Stopped\./, {}, SLOW);
    await new Promise((r) => setTimeout(r, 50));
    expect(sends).toEqual([]);
  });

  it("counts the seconds beside Stop from 5 s on, without a live role", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      hang();
      page();
      const box = await field();
      fireEvent.change(box, { target: { value: "Hi" } });
      await waitFor(() => expect(sendButton().disabled).toBe(false));
      fireEvent.click(sendButton());
      const stopBtn = await screen.findByRole("button", { name: "Stop" });
      const line = stopBtn.parentElement!.querySelector("p")!;
      expect(line.textContent).toBe("Answering…");
      expect(line.closest("[role]")).toBeNull();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(line.textContent).toBe("Answering…");
      await vi.advanceTimersByTimeAsync(8_000);
      expect(line.textContent).toBe("Answering… 12 s");
    } finally {
      vi.useRealTimers();
    }
  });

  /** A chat.send answering ndjson: `pieces` as text events, then (when `finish`) the done event; the stream stays open otherwise. */
  const streamed = (pieces: string[], finish: boolean) => {
    const base = fetch;
    let push: (line: object) => void = () => {};
    let close: () => void = () => {};
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send")) return base(url, init);
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          push = (line) => c.enqueue(enc.encode(`${JSON.stringify(line)}\n`));
          close = () => c.close();
          for (const text of pieces) push({ type: "text", text });
          if (finish) {
            push({ type: "done", answer: { turn_id: "ct_s", session_id: "cs_s", outcome: "answered", reply: pieces.join("") } });
            c.close();
          }
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
    }));
    return { push: (text: string) => push({ type: "text", text }), close: () => close() };
  };
  const startSend = async () => {
    page();
    fireEvent.change(await field(), { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
  };

  it("a stream that cuts after one text piece keeps the piece as a reply, with the error row and Try again beneath it, and one chat.send", async () => {
    const { close } = streamed(["Half an answer"], false);
    await startSend();
    await screen.findByText("Half an answer", {}, SLOW);
    close();
    const alert = await screen.findByRole("alert", {}, SLOW);
    const row = alert.closest("li")!;
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
    const kept = row.previousElementSibling!;
    expect(kept.getAttribute("data-from")).toBe("chat");
    expect(kept.textContent).toContain("Half an answer");
    expect(kept.previousElementSibling?.getAttribute("data-from")).toBe("you");
    expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/v1/chat/send"))).toHaveLength(1);
  });

  it("Try again after a kept reply puts the new answer below it, your message once, and the new answer keeps Regenerate", async () => {
    const { close } = streamed(["Half an answer"], false);
    await startSend();
    await screen.findByText("Half an answer", {}, SLOW);
    close();
    const retry = await screen.findByRole("button", { name: "Try again" }, SLOW);
    streamed(["Full answer."], true);
    fireEvent.click(retry);
    const answer = (await screen.findByText("Full answer.", {}, SLOW)).closest("li")!;
    expect(screen.queryByRole("alert")).toBeNull();
    expect(answer.previousElementSibling?.textContent).toContain("Half an answer");
    expect(screen.getAllByText("Hi")).toHaveLength(1);
    expect(within(answer).getByRole("button", { name: "Regenerate" })).toBeTruthy();
  });

  it("shows the streamed text in the pending message, dots only until the first text, and one chat.turns read on open", async () => {
    const { push } = streamed([], false);
    await startSend();
    const stopBtn = await screen.findByRole("button", { name: "Stop" });
    const line = stopBtn.parentElement!.querySelector("p")!;
    expect(line.textContent).toBe("Answering…");
    expect(screen.queryByText("Hello")).toBeNull();
    push("Hello");
    await screen.findByText("Hello", {}, SLOW);
    push(" there");
    await screen.findByText("Hello there", {}, SLOW);
    expect(line.textContent).toBe("Writing the answer…");
    // The empty page read the newest turn once; the send and its stream read no more, and no transcript.
    expect(fetched.filter((f) => f.includes("/api/v1/chat/turns"))).toHaveLength(1);
    expect(fetched.filter((f) => f.includes("/api/v1/chat/transcript"))).toEqual([]);
  });

  it("counts the seconds after the writing words from 5 s on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      streamed(["Part"], false);
      await startSend();
      const line = (await screen.findByRole("button", { name: "Stop" })).parentElement!.querySelector("p")!;
      await screen.findByText("Part", {}, SLOW);
      expect(line.textContent).toBe("Writing the answer…");
      await vi.advanceTimersByTimeAsync(12_000);
      expect(line.textContent).toBe("Writing the answer… 12 s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop keeps the text that arrived as the chat's reply, with no Stopped line, and later text is not shown", async () => {
    const { push } = streamed(["Half an answer"], false);
    await startSend();
    await screen.findByText("Half an answer", {}, SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect(screen.getByText("Half an answer")).toBeTruthy();
    expect(screen.queryByText(/^Stopped\./)).toBeNull();
    push(" and more");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/and more/)).toBeNull();
  });

  it("a finished stream shows the done answer once, replacing the pending text", async () => {
    streamed(["Whole ", "answer"], true);
    await startSend();
    await screen.findByText("Whole answer", {}, SLOW);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect(screen.getAllByText("Whole answer")).toHaveLength(1);
  });
});

describe("the empty page", () => {
  it("greets and offers example questions; a click puts the question in the composer and sends nothing", async () => {
    page();
    expect(screen.getByText("What do you want to know?")).toBeTruthy();
    const examples = screen.getByRole("list", { name: "Example questions" });
    const chips = within(examples).getAllByRole("button");
    expect(chips.map((b) => b.textContent)).toEqual(["What needs me today?", "What is the factory working on?", "What failed recently, and why?", "How much has the factory spent this week?"]);
    fireEvent.click(within(examples).getByRole("button", { name: "What needs me today?" }));
    const box = await field();
    expect(box.value).toBe("What needs me today?");
    expect(document.activeElement).toBe(box);
    expect(sends).toHaveLength(0);
    // Once something is asked, the greeting and the examples go.
    await ask("Hello");
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.queryByRole("list", { name: "Example questions" })).toBeNull();
  });
});

describe("sending a message", () => {
  it("with ?item=, carries the item's title, state and stage, with the session's token; the next message continues the session", async () => {
    page(ITEM);
    await ask("What is this?");
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    const sent = sends[0]!;
    expect(sent.token).toBe(TOKEN);
    expect(sent.body.text).toBe("About item: “Add a chat panel”, state Running, stage implement.\n\nWhat is this?");
    expect(sent.body.session_id).toBeUndefined();
    await screen.findByText("This is a build task.", {}, SLOW);
    await ask("And now?");
    await waitFor(() => expect(sends).toHaveLength(2), SLOW);
    expect(sends[1]!.body.session_id).toBe("cs_1");
  });

  it("with no item, sends the message alone and reads no items", async () => {
    page();
    await ask("Hello");
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    expect(sends[0]!.body.text).toBe("Hello");
    expect(fetched).not.toContain("GET /api/v1/items");
  });

  it("shows your message as a bubble and the reply as plain markdown: a code block in the code style, a table without pipes", async () => {
    page();
    await ask("Show me");
    await screen.findByText("This is a build task.", {}, SLOW);
    const mine = document.querySelector('li[data-from="you"]') as HTMLElement;
    expect(mine.className).toContain("items-end");
    expect(within(mine).getByText("Show me").className).toContain("rounded-card");
    const reply = document.querySelector('li[data-from="chat"]') as HTMLElement;
    expect(reply.querySelector("[data-markdown]")).not.toBeNull();
    const pre = reply.querySelector("pre") as HTMLElement;
    expect(pre.className).toContain("font-mono");
    expect(pre.className).toContain("bg-surface-2");
    expect(pre.textContent).toContain("+ new line");
    expect(reply.textContent).not.toContain("```");
    expect(within(reply).getByText("Alpha")).toBeTruthy();
    expect(reply.textContent).not.toContain("|");
    // A reply is plain text on the page, not a bubble or a Card.
    expect(reply.querySelector("section")).toBeNull();
  });

  it("shows a failed send in the chat's place, after your message, in plain words, and Try again sends it once more without a second copy", async () => {
    sendStatus = 503;
    sendBody = { error: "Chat is off: no model is configured (plugins.llm)." };
    page();
    await ask("Hi");
    const alert = await screen.findByRole("alert", {}, SLOW);
    expect(alert.textContent).toBe("Chat is off: no model is set up yet. Add one in Plugins, then try again.");
    // Owner 2026-11-27: the error read as yours, right-aligned under your bubble. It is the chat's turn: a row of its own
    // where the answer would be, holding Try again, right after your message.
    const row = alert.closest("li")!;
    expect(row.getAttribute("data-from")).toBe("chat");
    expect(row.previousElementSibling?.getAttribute("data-from")).toBe("you");
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(row.className).not.toMatch(/items-end|justify-end|text-right/);
    expect(alert.className).not.toMatch(/text-right/);
    sendStatus = 200;
    sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "Now it works." };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Now it works.", {}, SLOW);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("Hi")).toHaveLength(1);
    expect(sends.map((x) => x.body.text)).toEqual(["Hi", "Hi"]);
  });

  it("says why when the chat holds an answer back", async () => {
    sendBody = { turn_id: "ct_2", session_id: "cs_2", outcome: "refused", reason: "withheld" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toMatch(/held something private/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says what the model did: its own words on a failed call, or that it refused", async () => {
    sendBody = { turn_id: "ct_3", session_id: "cs_3", outcome: "failed", reason: "model_error", detail: "claude-cli: Not logged in · Please run /login" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toBe("No answer came back. The model call failed: claude-cli: Not logged in · Please run /login");
    cleanup();
    sendBody = { turn_id: "ct_4", session_id: "cs_4", outcome: "failed", reason: "model_refused" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toBe("No answer came back. The model refused to answer.");
  });

  it("a missing model credential reads as one sentence with Add model credential, not Try again", async () => {
    sendBody = { turn_id: "ct_5", session_id: "cs_5", outcome: "failed", reason: "setup_missing" };
    page();
    await ask("Hi");
    const text = (await screen.findByRole("alert", {}, SLOW)).textContent ?? "";
    expect(text).toBe("Chat needs a model credential to answer.");
    expect(text).not.toMatch(/[A-Z][A-Z0-9_]{3,}/);
    expect(text).not.toMatch(/npm run|docs\/setup\.md|No answer came back/);
    expect(screen.getByRole("button", { name: "Add model credential" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("Jump to latest", () => {
  /** The page inside a `data-scroll-root` of 1000px content in a 500px window; a send answers only once `answer()` is called. */
  const withRoot = () => {
    const root = document.createElement("div");
    root.setAttribute("data-scroll-root", "");
    document.body.appendChild(root);
    let top = 0;
    Object.defineProperty(root, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(root, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(root, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
    let answer = () => {};
    const gate = new Promise<void>((r) => { answer = r; });
    const real = fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      new URL(url, "http://127.0.0.1").pathname === "/api/v1/chat/send" ? gate.then(() => real(url, init)) : real(url, init));
    history.replaceState(null, "", "/app/chat");
    render(wrap(createElement(ChatPage)), { container: root });
    return { root, answer, scrollTo: (v: number) => { top = v; fireEvent.scroll(root); } };
  };
  const jump = () => screen.queryByRole("button", { name: "Jump to latest" });

  it("shows when a reply lands while scrolled up, scrolls to the end on click and hides", async () => {
    const { root, answer, scrollTo } = withRoot();
    await ask("Hello");
    scrollTo(100);
    expect(jump()).toBeNull();
    answer();
    await screen.findByText("This is a build task.", {}, SLOW);
    await waitFor(() => expect(jump()).not.toBeNull());
    fireEvent.click(jump()!);
    expect(root.scrollTop).toBe(1000);
    expect(jump()).toBeNull();
    root.remove();
  });

  it("hides when you scroll back to within 80px of the end, and never shows when you stayed at the end", async () => {
    const { root, answer, scrollTo } = withRoot();
    await ask("Hello");
    scrollTo(100);
    answer();
    await waitFor(() => expect(jump()).not.toBeNull(), SLOW);
    scrollTo(480);
    expect(jump()).toBeNull();
    root.remove();
  });

  it("is not shown when the reply lands at the end of the column", async () => {
    const { root, answer } = withRoot();
    await ask("Hello");
    answer();
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(jump()).toBeNull();
    root.remove();
  });
});

describe("the Runners tab's Chat Card", () => {
  it("shows the activity, recent turns with outcome and reason, and no raw ID", async () => {
    render(wrap(createElement(RunnersTab)));
    const card = await screen.findByRole("region", { name: "Chat" }, SLOW);
    await within(card).findByText("Answering 1 question now.", {}, SLOW);
    const table = within(card).getByRole("table", { name: "Recent chat turns" });
    expect(within(table).getByText("Answered")).toBeTruthy();
    expect(within(table).getByText("Held back")).toBeTruthy();
    expect(within(table).getByText(/held something private/)).toBeTruthy();
    expect(within(table).getAllByRole("button", { name: "Transcript" })).toHaveLength(3);
    for (const id of ["ct_run", "cs_ok", "ct_held", ITEM]) expect(document.body.textContent).not.toContain(id);
  });

  it("opens a turn's Transcript in a Dialog, without IDs", async () => {
    render(wrap(createElement(RunnersTab)));
    const card = await screen.findByRole("region", { name: "Chat" }, SLOW);
    const buttons = await within(card).findAllByRole("button", { name: "Transcript" }, SLOW);
    fireEvent.click(buttons[1]!);
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    expect(within(dialog).getByRole("heading", { name: "Chat transcript" })).toBeTruthy();
    await within(dialog).findByText("What is this?", {}, SLOW);
    expect(within(dialog).getByText("A build task.")).toBeTruthy();
    // The context line each message starts with is not shown back.
    expect(dialog.textContent).not.toContain("About item");
    expect(dialog.textContent).not.toContain("cs_ok");
  });

  it("says in plain words when the turns cannot load, without the address it asked", async () => {
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      String(url).includes("/api/v1/chat/turns") ? new Response(JSON.stringify({ error: "Not found." }), { status: 404 }) : base(url, init)));
    render(wrap(createElement(RunnersTab)));
    const card = await screen.findByRole("region", { name: "Chat" }, SLOW);
    const alert = await within(card).findByRole("alert", {}, SLOW);
    expect(alert.textContent).toBe("Could not load: recent chat turns");
    expect(card.textContent).not.toMatch(/\/api\/|HTTP|limit/);
  });

  it("is part of Health's Runners tab", () => {
    expect(readFileSync("web/src/views/pages.tsx", "utf8")).toMatch(/<ChatCard \/>/);
  });
});

describe("images in the composer", () => {
  let urls: number;
  beforeEach(() => {
    urls = 0;
    // jsdom has no object URLs; each picture gets its own.
    URL.createObjectURL = vi.fn(() => `blob:pic-${urls++}`);
    URL.revokeObjectURL = vi.fn();
  });
  const tray = () => screen.queryByRole("list", { name: "Images to send" });
  const thumbs = () => [...(tray()?.querySelectorAll("img") ?? [])].map((i) => i.getAttribute("alt"));

  it("paste, drop and the attach button each add a thumbnail; Remove takes one away", async () => {
    page();
    const box = await field();
    fireEvent.paste(box, { clipboardData: { files: [png("pasted.png")] } });
    await waitFor(() => expect(thumbs()).toEqual(["pasted.png"]), SLOW);
    const dropped = { types: ["Files"], files: [png("dropped.png")] };
    fireEvent.dragOver(await form(), { dataTransfer: dropped });
    expect((await form()).querySelector("[data-dropping]")).not.toBeNull();
    fireEvent.drop(await form(), { dataTransfer: dropped });
    expect((await form()).querySelector("[data-dropping]")).toBeNull();
    await waitFor(() => expect(thumbs()).toEqual(["pasted.png", "dropped.png"]), SLOW);
    expect(screen.getByRole("button", { name: "Add images" })).toBeTruthy();
    expect((await picker()).accept).toBe("image/png,image/jpeg,image/gif,image/webp");
    fireEvent.change(await picker(), { target: { files: [png("picked.png")] } });
    await waitFor(() => expect(thumbs()).toEqual(["pasted.png", "dropped.png", "picked.png"]), SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Remove dropped.png" }));
    expect(thumbs()).toEqual(["pasted.png", "picked.png"]);
    // A paste of text only is the text's: no thumbnail.
    fireEvent.paste(box, { clipboardData: { files: [] } });
    expect(thumbs()).toHaveLength(2);
  });

  it("with only an image, Send is on and sends its name and bytes; the message shows it, and a click opens it larger", async () => {
    page();
    await field();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send" })).not.toBeNull(), SLOW);
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(await picker(), { target: { files: [png("chart.png")] } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    expect(sends[0]!.body).toEqual({ text: "", images: [{ name: "chart.png", data: b64 }] });
    expect(tray()).toBeNull();
    const mine = await screen.findByRole("list", { name: "Your images" });
    const open = within(mine).getByRole("button", { name: "Open chart.png" });
    expect(within(open).getByRole("img", { name: "chart.png" }).getAttribute("src")).toMatch(/^blob:/);
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    expect(within(dialog).getByRole("heading", { name: "chart.png" })).toBeTruthy();
    expect(within(dialog).getByRole("img", { name: "chart.png" })).toBeTruthy();
  });

  it("a message of yours with an image has Copy but no Edit, even when it is the newest", async () => {
    page();
    fireEvent.change(await field(), { target: { value: "What is this chart?" } });
    fireEvent.change(await picker(), { target: { files: [png("chart.png")] } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.getByRole("button", { name: "Copy your message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("names a file of another type, one over 5 MB and a sixth image, and sends none of them", async () => {
    page();
    await field();
    const pdf = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });
    const files = [...["a", "b", "c", "d", "e"].map((n) => png(`${n}.png`)), png("f.png"), png("big.png", 5 * 1024 * 1024 + 1), pdf];
    fireEvent.change(await picker(), { target: { files } });
    const alerts = await screen.findAllByRole("alert", {}, SLOW);
    expect(alerts.map((a) => a.textContent)).toEqual([
      "“f.png” can’t be sent: a message takes at most 5 images. Remove it to go on.",
      "“big.png” can’t be sent: it is larger than 5 MB. Remove it to go on.",
      "“notes.pdf” can’t be sent: only png, jpeg, gif and webp images can. Remove it to go on.",
    ]);
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    expect(sends[0]!.body.images!.map((i: { name: string }) => i.name)).toEqual(["a.png", "b.png", "c.png", "d.png", "e.png"]);
  });

  it("says in plain words which image the chat did not send, above the reply", async () => {
    sendBody = { ...sendBody, reply: "One image read.", images_withheld: ["key.png"] };
    page();
    await field();
    fireEvent.change(await picker(), { target: { files: [png("key.png"), png("ok.png")] } });
    await ask("What are these?");
    await screen.findByText("One image read.", {}, SLOW);
    expect(screen.getByText("Not sent to the chat: “key.png”. It looked like it held a password or key, so it stayed here.")).toBeTruthy();
  });

  it("the Runners transcript shows a stored message's images, read through chat.image", async () => {
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/chat/transcript") {
        return json(200, { messages: [{ seq: 0, role: "user", content: "", images: [{ id: "at_1", name: "chart.png", media_type: "image/png", size_bytes: 11 }] }, { seq: 1, role: "assistant", content: "A chart." }] });
      }
      if (u.pathname === "/api/v1/chat/image") return json(200, { id: u.searchParams.get("id"), name: "chart.png", media_type: "image/png", size_bytes: 11, data: b64 });
      return base(url, init);
    }));
    render(wrap(createElement(RunnersTab)));
    const card = await screen.findByRole("region", { name: "Chat" }, SLOW);
    fireEvent.click((await within(card).findAllByRole("button", { name: "Transcript" }, SLOW))[1]!);
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    await within(dialog).findByRole("img", { name: "chart.png" }, SLOW);
    expect(within(dialog).getByText("A chart.")).toBeTruthy();
  });
});

describe("Copy on the page", () => {
  it("each reply and your own message has a Copy button that writes its stored text, without the context line", async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => void writes.push(v) } });
    page(ITEM);
    await ask("What is this?");
    await screen.findByText("This is a build task.", {}, SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Copy your message" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy reply" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes).toEqual(["What is this?", REPLY]);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writes.at(-1)).toBe("- old line\n+ new line"));
    Reflect.deleteProperty(navigator, "clipboard");
  });
});

describe("Regenerate on the newest reply", () => {
  const regen = () => screen.queryAllByRole("button", { name: "Regenerate" }) as HTMLButtonElement[];
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:pic");
    URL.revokeObjectURL = vi.fn();
  });

  it("only the newest reply has it, beside Copy; it re-sends your message and replaces the reply", async () => {
    page();
    await ask("First?");
    await screen.findByText("This is a build task.", {}, SLOW);
    sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
    await ask("Second?");
    await screen.findByText("Second answer.", {}, SLOW);
    expect(regen()).toHaveLength(1);
    const button = regen()[0] as HTMLButtonElement;
    expect(button.title).toBe("Regenerate");
    expect(button.parentElement).toBe(screen.getAllByRole("button", { name: "Copy reply" }).at(-1)?.closest("span")?.parentElement);
    sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    fireEvent.click(button);
    await screen.findByText("Better answer.", {}, SLOW);
    expect(screen.queryByText("Second answer.")).toBeNull();
    expect(screen.getAllByText("Second?")).toHaveLength(1);
    expect(sends.map((x) => x.body.text)).toEqual(["First?", "Second?", "Second?"]);
    expect(sends[2]?.body.session_id).toBe("cs_1");
    expect(regen()).toHaveLength(1);
  });

  it("replaces the server's newest turn: same text, images and session, replace_last_turn true, the draft kept; a failed one's Try again keeps the flag", async () => {
    page();
    await field();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send" })).not.toBeNull(), SLOW);
    fireEvent.change(await picker(), { target: { files: [png("chart.png")] } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await screen.findByText("This is a build task.", {}, SLOW);
    fireEvent.change(await field(), { target: { value: "half typed" } });
    sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "failed", reason: "model_error", detail: "boom" };
    fireEvent.click(regen()[0]!);
    await screen.findByRole("button", { name: "Try again" }, SLOW);
    expect(sends).toHaveLength(2);
    expect(sends[0]!.body).not.toHaveProperty("replace_last_turn");
    expect(sends[1]!.body).toEqual({ session_id: "cs_1", text: "", images: [{ name: "chart.png", data: b64 }], replace_last_turn: true });
    expect((await field()).value).toBe("half typed");
    sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Better answer.", {}, SLOW);
    expect(sends[2]!.body).toEqual(sends[1]!.body);
  });

  it("is on the Stopped line too and re-sends the stopped message; it is not shown while an answer is pending", async () => {
    const base = fetch;
    let hold = true;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!hold || !String(url).includes("/api/v1/chat/send")) return base(url, init);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }));
    page();
    await ask("Hi");
    expect(regen()).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await screen.findByText(/^Stopped\./, {}, SLOW);
    hold = false;
    fireEvent.click(regen()[0] as HTMLButtonElement);
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.queryByText(/^Stopped\./)).toBeNull();
    expect(screen.getAllByText("Hi")).toHaveLength(1);
    expect(sends.map((x) => x.body.text)).toEqual(["Hi"]);
  });

  it("is not on a reply opened from Recent that follows no message of yours", () => {
    expect(readFileSync("web/src/views/chat-page.tsx", "utf8")).toContain("mineBefore(at) !== undefined");
    expect(readFileSync("web/src/views/chat-conversation.ts", "utf8")).toContain('return m?.who === "you" ? m : undefined;');
  });
});

describe("Edit on your newest message", () => {
  const edits = () => screen.queryAllByRole("button", { name: "Edit" }) as HTMLButtonElement[];

  it("only your newest message has it, an icon before Copy in its ButtonRow", async () => {
    page();
    await ask("First?");
    await screen.findByText("This is a build task.", {}, SLOW);
    sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
    await ask("Second?");
    await screen.findByText("Second answer.", {}, SLOW);
    expect(edits()).toHaveLength(1);
    const edit = edits()[0]!;
    expect(edit.title).toBe("Edit");
    const copy = screen.getAllByRole("button", { name: "Copy your message" }).at(-1)!;
    const row = copy.closest("span")?.parentElement;
    expect(edit.parentElement).toBe(row);
    expect([...row!.children].indexOf(edit)).toBeLessThan([...row!.children].indexOf(copy.closest("span")!));
    expect(edit.closest("li")).toBe(screen.getByText("Second?").closest("li"));
    expect(edit.querySelector("svg")).not.toBeNull();
  });

  it("puts your message in the composer; Send replaces it and its reply, with replace_last_turn on the session", async () => {
    page();
    await ask("First?");
    await screen.findByText("This is a build task.", {}, SLOW);
    sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
    await ask("Secnd?");
    await screen.findByText("Second answer.", {}, SLOW);
    fireEvent.click(edits()[0]!);
    await waitFor(async () => expect((await field()).value).toBe("Secnd?"));
    sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    await ask("Second?");
    await screen.findByText("Better answer.", {}, SLOW);
    expect(sends[2]?.body).toEqual({ session_id: "cs_1", text: "Second?", replace_last_turn: true });
    expect(sends.slice(0, 2).map((x) => x.body)).not.toContainEqual(expect.objectContaining({ replace_last_turn: true }));
    expect(screen.queryByText("Secnd?")).toBeNull();
    expect(screen.queryByText("Second answer.")).toBeNull();
    expect(screen.getAllByText("Second?")).toHaveLength(1);
    expect(screen.getByText("First?")).toBeTruthy();
    expect((await field()).value).toBe("");
    expect(edits()).toHaveLength(1);
  });

  it("is hidden while an answer is pending", async () => {
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send")) return base(url, init);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }));
    page();
    await ask("Hi");
    await screen.findByRole("button", { name: "Stop" });
    expect(screen.getByRole("button", { name: "Copy your message" })).toBeTruthy();
    expect(edits()).toHaveLength(0);
  });
});

describe("Continue your last chat", () => {
  let transcripts: string[];
  let limits: string[];
  beforeEach(() => {
    transcripts = [];
    limits = [];
    turns = [{ turn_id: "ct_ok", session_id: "cs_ok", status: "answered", reason: null, preview: "What is this?", created_at: AT, finished_at: AT }];
    const base = fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/chat/turns") limits.push(u.searchParams.get("limit") ?? "");
      if (u.pathname === "/api/v1/chat/transcript") {
        transcripts.push(u.searchParams.get("session_id") ?? "");
        return json(200, { messages: [
          { seq: 0, role: "user", content: "About item: “Add a chat panel”, state Running, stage implement.\n\nWhat is this?", images: [{ id: "i1", name: "a.png", media_type: "image/png", size_bytes: 1 }] },
          { seq: 1, role: "assistant", content: "A build task." },
          { seq: 2, role: "tool", content: "ignored" },
        ] });
      }
      return base(url, init);
    }));
  });

  it("shows the ghost button above the examples, reads one turn and no transcript until it is clicked", async () => {
    page();
    const button = await screen.findByRole("button", { name: "Continue your last chat" }, SLOW);
    expect(button.className).not.toContain("border-border-strong");
    const examples = screen.getByRole("list", { name: "Example questions" });
    expect(button.compareDocumentPosition(examples) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(limits).toEqual(["1"]);
    expect(transcripts).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Recent" })).toBeNull();
  });

  it("fills the conversation as text only and continues the session on the next send", async () => {
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Continue your last chat" }, SLOW));
    expect(await screen.findByText("A build task.", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("What is this?")).toBeTruthy();
    expect(screen.queryByText(/About item/)).toBeNull();
    expect(screen.queryByText("ignored")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(transcripts).toEqual(["cs_ok"]);
    expect((await field()).value).toBe("");
    await ask("And now?");
    await waitFor(() => expect(sends).toHaveLength(1), SLOW);
    expect(sends[0]?.body.session_id).toBe("cs_ok");
  });

  it("shows no button without a stored session or when the newest session has no messages", async () => {
    turns = [];
    page();
    await field();
    await waitFor(() => expect(limits).toEqual(["1"]));
    expect(screen.queryByRole("button", { name: "Continue your last chat" })).toBeNull();
    cleanup();
    turns = [{ turn_id: "ct_x", session_id: "cs_x", status: "failed", reason: "error", preview: null, created_at: AT, finished_at: AT }];
    page();
    await field();
    await waitFor(() => expect(limits).toEqual(["1", "1"]));
    expect(screen.queryByRole("button", { name: "Continue your last chat" })).toBeNull();
  });

  it("reads nothing while the conversation holds messages", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["chat", "conversation"], { said: [{ id: 1, who: "you", text: "Hi" }] });
    render(wrap(createElement(ChatPage), client));
    await field();
    expect(screen.getByText("Hi")).toBeTruthy();
    expect(fetched.filter((f) => /\/chat\/(turns|transcript)/.test(f))).toEqual([]);
  });
});

describe("the typed client only", () => {
  const sources = ["web/src/views/chat-conversation.ts", "web/src/views/chat-card.tsx"].map((f) => readFileSync(f, "utf8"));
  it("calls no fetch of its own and reads and writes through the generated client", () => {
    for (const source of sources) {
      expect(source).not.toMatch(/\bfetch\(/);
      expect(source).not.toMatch(/XMLHttpRequest|postJson|getJson/);
      expect(source).toContain('from "../api/generated.js"');
    }
    for (const name of ["chatSendStream", "chatTurns", "chatTranscript"]) expect(sources.join("\n")).toContain(name);
    expect(sources[0]).toMatch(/chatTurns\(\{ limit: 1 \}\)/);
  });

  it("the Chat page sends through chatSendStream and writes no fetch, no phase poll", () => {
    for (const f of ["web/src/views/chat-page.tsx", "web/src/views/chat-conversation.ts", "web/src/views/chat-parts.tsx"]) {
      const source = readFileSync(f, "utf8");
      expect(source).not.toMatch(/\bfetch\b/);
      expect(source).not.toMatch(/PHASE_POLL_MS|refetchInterval|"phase"/);
    }
    expect(readFileSync("web/src/views/chat-conversation.ts", "utf8")).toContain("chatSendStream");
  });

  it("names no ID field in its texts", () => {
    expect(readFileSync("web/src/i18n/en/chat.ts", "utf8")).not.toMatch(/turn_id|session_id|item_id/);
  });
});
