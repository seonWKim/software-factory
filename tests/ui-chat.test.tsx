// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { readFileSync } from "node:fs";
import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../web/src/i18n/en.js";
import { App, ChatPage, RunnersTab, SLOW, AT, ITEM, REPLY, TOKEN, fake, json, item, wrap, page, field, sendButton, ask, said, png, b64, picker } from "./ui-chat-fake.js";

const PARTS_MODULE = "../web/src/components/ui/parts.js";
const { BUBBLE, BUBBLE_OWNER, MESSAGE_FRAME } = (await import(/* @vite-ignore */ PARTS_MODULE)) as Record<"BUBBLE" | "BUBBLE_OWNER" | "MESSAGE_FRAME", string>;
const THREAD_MODULE = "../web/src/views/thread.js";
const { Thread } = (await import(/* @vite-ignore */ THREAD_MODULE)) as { Thread: FunctionComponent<{ entries: readonly Record<string, unknown>[]; now: number }> };

describe("Chat and decision boxes", () => {
  it.each(["chat-page", "thread", "transcript", "chat-images", "chat-decision", "chat-held", "command-box", "chat-suggestions-card", "decision-card"])("%s takes its radius and fill from parts.tsx, never by hand", (view) => {
    const src = readFileSync(`web/src/views/${view}.tsx`, "utf8");
    expect(src.match(/rounded-(?:control|box|card|row)\b|\bbg-surface-2\b/g)).toBeNull();
  });

  it("an item's thread draws the owner's message as a bubble and the factory's in the plain frame", () => {
    const entry = (seq: number, role: string) => ({ seq, anchor: `m${seq}`, role, author: role, channel: "dashboard", kind: "message", at: AT, body: `From ${role}` });
    render(createElement(Thread, { entries: [entry(1, "owner"), entry(2, "factory")], now: Date.parse(AT) }));
    expect(document.querySelector('li[data-role="owner"]')!.className).toContain(BUBBLE_OWNER);
    expect(document.querySelector('li[data-role="factory"]')!.className).toContain(MESSAGE_FRAME);
  });
});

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
    expect(said().getByText("What is this?")).toBeTruthy();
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
    await screen.findByText("You stopped this answer before it wrote anything. Ask again to get a full answer.", {}, SLOW);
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
    await screen.findByText(/^You stopped this answer/, {}, SLOW);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.sends).toEqual([]);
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
      const line = stopBtn.closest("[data-working]")!.querySelector("[data-elapsed]")!;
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
    expect(said().getAllByText("Hi")).toHaveLength(1);
    expect(within(answer).getByRole("button", { name: "Regenerate" })).toBeTruthy();
  });

  it("shows the streamed text in the pending message, dots only until the first text, and no chat.turns read", async () => {
    const { push } = streamed([], false);
    await startSend();
    const stopBtn = await screen.findByRole("button", { name: "Stop" });
    const line = stopBtn.closest("[data-working]")!.querySelector("[data-elapsed]")!;
    expect(line.textContent).toBe("Answering…");
    expect(screen.queryByText("Hello")).toBeNull();
    push("Hello");
    await screen.findByText("Hello", {}, SLOW);
    push(" there");
    await screen.findByText("Hello there", {}, SLOW);
    expect(line.textContent).toBe("Writing the answer…");
    // The page reads the list of chats, so neither the empty page nor the send reads the turns or a transcript.
    expect(fake.fetched.filter((f) => f.includes("/api/v1/chat/turns"))).toEqual([]);
    expect(fake.fetched.filter((f) => f.includes("/api/v1/chat/transcript"))).toEqual([]);
  });

  it("counts the seconds after the writing words from 5 s on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      streamed(["Part"], false);
      await startSend();
      const line = (await screen.findByRole("button", { name: "Stop" })).closest("[data-working]")!.querySelector("[data-elapsed]")!;
      await screen.findByText("Part", {}, SLOW);
      expect(line.textContent).toBe("Writing the answer…");
      await vi.advanceTimersByTimeAsync(12_000);
      expect(line.textContent).toBe("Writing the answer… 12 s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop keeps the text that arrived as a reply marked stopped, with the note under it, Copy and Regenerate, and later text is not shown", async () => {
    const { push } = streamed(["Half an answer"], false);
    await startSend();
    await screen.findByText("Half an answer", {}, SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect(screen.getByText("Half an answer")).toBeTruthy();
    const note = screen.getByText("You stopped this answer. What you see is all that was written. Ask again to get a full answer.");
    expect(note.className).toContain("text-text-2");
    expect(note.previousElementSibling?.textContent).toContain("Half an answer");
    expect(screen.getByRole("button", { name: "Copy reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeTruthy();
    expect(screen.queryByText(/^You stopped this answer before/)).toBeNull();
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

describe("a reply's facts", () => {
  const facts = async (over: Record<string, unknown>) => {
    Object.assign(fake.sendBody, over);
    page();
    await ask("Hi");
    await screen.findByText("This is a build task.", {}, SLOW);
    return document.querySelector("[data-reply-facts]")?.textContent ?? null;
  };
  it.each([
    [{ cost_usd: 0.0382, duration_ms: 6120 }, "$0.04 · 6s"],
    [{ cost_usd: 0.0011, duration_ms: 83_400 }, "<$0.01 · 1m 23s"],
    [{ cost_usd: null, duration_ms: 420 }, "<1s"],
    [{ cost_usd: 0, duration_ms: 2000 }, "2s"],
  ])("%j reads %s", async (over, text) => {
    expect(await facts(over)).toBe(text);
  });
});

describe("sending a message", () => {
  it("with ?item=, carries the item's title, state and stage, with the session's token; the next message continues the session", async () => {
    page(ITEM);
    await ask("What is this?");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    const sent = fake.sends[0]!;
    expect(sent.token).toBe(TOKEN);
    expect(sent.body.text).toBe("About item: “Add a chat panel”, state Running, stage implement.\n\nWhat is this?");
    expect(sent.body.session_id).toBeUndefined();
    await screen.findByText("This is a build task.", {}, SLOW);
    await ask("And now?");
    await waitFor(() => expect(fake.sends).toHaveLength(2), SLOW);
    expect(fake.sends[1]!.body.session_id).toBe("cs_1");
  });

  it("with no item, sends the message alone and reads no items", async () => {
    page();
    await ask("Hello");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.text).toBe("Hello");
    expect(fake.fetched).not.toContain("GET /api/v1/items");
  });

  it("shows your message as a bubble and the reply as plain markdown: a code block in the code style, a table without pipes", async () => {
    page();
    await ask("Show me");
    await screen.findByText("This is a build task.", {}, SLOW);
    const mine = document.querySelector('li[data-from="you"]') as HTMLElement;
    expect(mine.className).toContain("items-end");
    expect(within(mine).getByText("Show me").className).toContain(BUBBLE);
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
    fake.sendStatus = 503;
    fake.sendBody = { error: "Chat is off: no model is configured (plugins.llm)." };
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
    fake.sendStatus = 200;
    fake.sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "Now it works." };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Now it works.", {}, SLOW);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(said().getAllByText("Hi")).toHaveLength(1);
    expect(fake.sends.map((x) => x.body.text)).toEqual(["Hi", "Hi"]);
  });

  it("says why when the chat holds an answer back", async () => {
    fake.sendBody = { turn_id: "ct_2", session_id: "cs_2", outcome: "refused", reason: "withheld" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toMatch(/held something private/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says what the model did: its own words on a failed call, or that it refused", async () => {
    fake.sendBody = { turn_id: "ct_3", session_id: "cs_3", outcome: "failed", reason: "model_error", detail: "claude-cli: Not logged in · Please run /login" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toBe("No answer came back. The AI service failed: claude-cli: Not logged in · Please run /login. Try again in a minute.");
    cleanup();
    fake.sendBody = { turn_id: "ct_4", session_id: "cs_4", outcome: "failed", reason: "model_refused" };
    page();
    await ask("Hi");
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toBe("No answer came back. The model refused to answer. Ask again in other words.");
  });

  it("a missing model credential reads as one sentence with Add model credential, not Try again", async () => {
    fake.sendBody = { turn_id: "ct_5", session_id: "cs_5", outcome: "failed", reason: "setup_missing" };
    page();
    await ask("Hi");
    const text = (await screen.findByRole("alert", {}, SLOW)).textContent ?? "";
    expect(text).toBe("Chat needs a model credential to answer. Add one, then try again.");
    expect(text).not.toMatch(/[A-Z][A-Z0-9_]{3,}/);
    expect(text).not.toMatch(/npm run|docs\/setup\.md|No answer came back/);
    expect(screen.getByRole("button", { name: "Add model credential" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe.each([["beside the recent chats, its own box scrolls", 1280], ["below 1024px, the app's column scrolls", 820]])("Jump to latest: %s", (_name, width) => {
  beforeEach(() => void (window.innerWidth = width));
  afterEach(() => void (window.innerWidth = 1024));
  /** The page with 1000px content in a 500px scrolling box; a send answers only once `answer()` is called. */
  const withRoot = () => {
    const app = document.createElement("div");
    app.setAttribute("data-scroll-root", "");
    document.body.appendChild(app);
    let answer = () => {};
    const gate = new Promise<void>((r) => { answer = r; });
    const real = fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      new URL(url, "http://127.0.0.1").pathname === "/api/v1/chat/send" ? gate.then(() => real(url, init)) : real(url, init));
    history.replaceState(null, "", "/app/chat");
    render(wrap(createElement(ChatPage)), { container: app });
    const root = document.querySelector<HTMLElement>("[data-chat-scroll]") ?? app;
    expect(root === app).toBe(width < 1024);
    let top = 0;
    Object.defineProperty(root, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(root, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(root, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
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
    document.querySelector("[data-scroll-root]")!.remove();
  });

  it("hides when you scroll back to within 80px of the end, and never shows when you stayed at the end", async () => {
    const { root, answer, scrollTo } = withRoot();
    await ask("Hello");
    scrollTo(100);
    answer();
    await waitFor(() => expect(jump()).not.toBeNull(), SLOW);
    scrollTo(480);
    expect(jump()).toBeNull();
    document.querySelector("[data-scroll-root]")!.remove();
  });

  it("is not shown when the reply lands at the end of the column", async () => {
    const { root, answer } = withRoot();
    await ask("Hello");
    answer();
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(jump()).toBeNull();
    document.querySelector("[data-scroll-root]")!.remove();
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
    fake.sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
    await ask("Second?");
    await screen.findByText("Second answer.", {}, SLOW);
    expect(regen()).toHaveLength(1);
    const button = regen()[0] as HTMLButtonElement;
    expect(button.title).toBe("Regenerate");
    expect(button.parentElement).toBe(screen.getAllByRole("button", { name: "Copy reply" }).at(-1)?.closest("span")?.parentElement);
    fake.sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    fireEvent.click(button);
    await screen.findByText("Better answer.", {}, SLOW);
    expect(screen.queryByText("Second answer.")).toBeNull();
    expect(screen.getAllByText("Second?")).toHaveLength(1);
    expect(fake.sends.map((x) => x.body.text)).toEqual(["First?", "Second?", "Second?"]);
    expect(fake.sends[2]?.body.session_id).toBe("cs_1");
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
    fake.sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "failed", reason: "model_error", detail: "boom" };
    fireEvent.click(regen()[0]!);
    await screen.findByRole("button", { name: "Try again" }, SLOW);
    expect(fake.sends).toHaveLength(2);
    expect(fake.sends[0]!.body).not.toHaveProperty("replace_last_turn");
    expect(fake.sends[1]!.body).toEqual({ session_id: "cs_1", text: "", images: [{ name: "chart.png", data: b64 }], replace_last_turn: true });
    expect((await field()).value).toBe("half typed");
    fake.sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Better answer.", {}, SLOW);
    expect(fake.sends[2]!.body).toEqual(fake.sends[1]!.body);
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
    await screen.findByText(/^You stopped this answer/, {}, SLOW);
    expect(screen.queryByText(/What you see is all that was written/)).toBeNull();
    hold = false;
    fireEvent.click(regen()[0] as HTMLButtonElement);
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.queryByText(/^You stopped this answer/)).toBeNull();
    expect(said().getAllByText("Hi")).toHaveLength(1);
    expect(fake.sends.map((x) => x.body.text)).toEqual(["Hi"]);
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
    fake.sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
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
    fake.sendBody = { turn_id: "ct_2", session_id: "cs_1", outcome: "answered", reply: "Second answer." };
    await ask("Secnd?");
    await screen.findByText("Second answer.", {}, SLOW);
    fireEvent.click(edits()[0]!);
    await waitFor(async () => expect((await field()).value).toBe("Secnd?"));
    fake.sendBody = { turn_id: "ct_3", session_id: "cs_1", outcome: "answered", reply: "Better answer." };
    await ask("Second?");
    await screen.findByText("Better answer.", {}, SLOW);
    expect(fake.sends[2]?.body).toEqual({ session_id: "cs_1", text: "Second?", replace_last_turn: true });
    expect(fake.sends.slice(0, 2).map((x) => x.body)).not.toContainEqual(expect.objectContaining({ replace_last_turn: true }));
    expect(screen.queryByText("Secnd?")).toBeNull();
    expect(screen.queryByText("Second answer.")).toBeNull();
    expect(screen.getAllByText("Second?")).toHaveLength(1);
    expect(said().getByText("First?")).toBeTruthy();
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
    fake.recent = { chats: [{ session_id: "cs_ok", preview: "What is this?", last_at: AT }], total: 1 };
    const base = fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://127.0.0.1");
      if (u.pathname === "/api/v1/chats/recent" && u.searchParams.get("limit") === "1") limits.push("1");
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

  it("shows the ghost button below the starter cards, reads one chat and no transcript until it is clicked", async () => {
    fake.starters = [{ kind: "item", id: ITEM, title: "Add a chat panel", state: "needs_approval" }];
    page();
    const button = await screen.findByRole("button", { name: "Continue your last chat" }, SLOW);
    expect(button.className).not.toContain("border-border-strong");
    const cards = await screen.findByRole("list", { name: "Needs you" }, SLOW);
    expect(button.compareDocumentPosition(cards) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(limits).toEqual(["1"]);
    expect(transcripts).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Recent" })).toBeNull();
  });

  it("fills the conversation as text only and continues the session on the next send", async () => {
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Continue your last chat" }, SLOW));
    expect(await screen.findByText("A build task.", {}, SLOW)).toBeTruthy();
    // Once as the chat's title in the list, once as the message.
    expect(screen.getAllByText("What is this?")).toHaveLength(2);
    expect(screen.queryByText(/About item/)).toBeNull();
    expect(screen.queryByText("ignored")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(transcripts).toEqual(["cs_ok"]);
    expect((await field()).value).toBe("");
    await ask("And now?");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]?.body.session_id).toBe("cs_ok");
  });

  it("draws the card a stored reply held, with its body and its buttons, and an answered one without them", async () => {
    const base = fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    const card = { tool: "build_change", body: "Add port 4310 under Start." };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => new URL(url, "http://127.0.0.1").pathname !== "/api/v1/chat/transcript" ? base(url, init) : json(200, {
      messages: [{ seq: 0, role: "user", content: "Do it" }, { seq: 3, role: "assistant", content: "First." }, { seq: 4, role: "user", content: "And" }, { seq: 7, role: "assistant", content: "Second." }],
      held: [{ ...card, seq: 3, id: "hw_1", summary: "Old change", state: "cancelled" }, { ...card, seq: 7, id: "hw_2", summary: "Name the port" }],
    })));
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Continue your last chat" }, SLOW));
    await screen.findByText("Second.", {}, SLOW);
    const [old, waiting] = [...document.querySelectorAll("[data-chat-held]")] as [HTMLElement, HTMLElement];
    expect(old.textContent).toContain("Cancelled. Nothing ran.");
    expect(within(old).queryByRole("button", { name: "Build" })).toBeNull();
    expect(waiting.textContent).toContain("Name the port");
    expect(within(waiting).getByText("Add port 4310 under Start.")).toBeTruthy();
    expect(within(waiting).getByRole("button", { name: "Build" })).toBeTruthy();
  });

  it("shows no button without a stored session or when the newest chat has no title", async () => {
    fake.recent = { chats: [], total: 0 };
    page();
    await field();
    await waitFor(() => expect(limits).toEqual(["1"]));
    expect(screen.queryByRole("button", { name: "Continue your last chat" })).toBeNull();
    cleanup();
    fake.recent = { chats: [{ session_id: "cs_x", preview: null, last_at: AT }], total: 1 };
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
    expect(fake.fetched.filter((f) => /\/chat\/(turns|transcript)/.test(f))).toEqual([]);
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
    expect(sources[0]).toMatch(/chatsRecent\(\{ limit: 1 \}\)/);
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
