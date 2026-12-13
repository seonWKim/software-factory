// @vitest-environment jsdom
// The Chat page's list of recent chats (web/src/views/chat-recent.tsx, design 09-dashboard-chat): rows by day, opening
// one and continuing its session, switching while an answer streams, a reload, and the panel below 1024px.

import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPage, SLOW, ask, fake, field, json, picker, png, said, wrap } from "./ui-chat-fake.js";

/** A local time `days` days ago at `hour`. */
const ago = (days: number, hour = 0, minute = 0) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days, hour, minute).toISOString();
};
const STORED: Record<string, [string, string]> = { cs_a: ["Chat A?", "Answer A."], cs_b: ["Chat B?", "Answer B."] };

/** The transcripts asked for, and what a chat.send answers when a test drives its stream. */
let read: string[];
let transcript: (id: string) => Response;
let streams: { body: { session_id?: string; text: string }; signal: AbortSignal; text: (s: string) => void; done: (session: string, reply: string) => void }[] | null;

beforeEach(() => {
  read = [];
  streams = null;
  transcript = (id) => json(200, { messages: (STORED[id] ?? []).map((content, seq) => ({ seq, role: seq === 0 ? "user" : "assistant", content })) });
  fake.recent = { chats: [{ session_id: "cs_a", preview: "Chat A?", last_at: ago(0, 0, 1) }, { session_id: "cs_b", preview: "Chat B?", last_at: ago(1, 9) }], total: 2 };
  const base = fetch;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/chat/transcript") {
      read.push(u.searchParams.get("session_id")!);
      return Promise.resolve(transcript(read.at(-1)!));
    }
    if (u.pathname !== "/api/v1/chat/send" || streams === null) return base(url, init);
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (x) => void (c = x) });
    const line = (o: object) => c.enqueue(new TextEncoder().encode(`${JSON.stringify(o)}\n`));
    streams.push({
      body: JSON.parse(String(init!.body)), signal: init!.signal!, text: (text) => line({ type: "text", text }),
      done: (session_id, reply) => {
        line({ type: "done", answer: { turn_id: "ct_s", session_id, outcome: "answered", reply } });
        c.close();
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
  }));
});
afterEach(() => void (window.innerWidth = 1024));

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const open = (path = "/app/chat", client = newClient()) => {
  history.replaceState(null, "", path);
  render(wrap(createElement(ChatPage), client));
  return client;
};
const list = () => within(screen.getByRole("navigation", { name: "Recent chats" }));
const row = (name: string) => list().findByRole("link", { name }, SLOW);
const current = () => [...document.querySelectorAll('[data-chat-list] [aria-current="true"] a')].map((a) => a.textContent);

describe("the list", () => {
  it("shows each chat's first words and time under Today, Yesterday and Earlier, in the server's order, and says when there are more", async () => {
    fake.recent = {
      chats: [
        { session_id: "cs_1", preview: "One", last_at: ago(0, 0, 2) }, { session_id: "cs_2", preview: "Two", last_at: ago(0, 0, 1) },
        { session_id: "cs_3", preview: "Three", last_at: ago(1, 23, 59) }, { session_id: "cs_4", preview: "Four", last_at: ago(2, 23, 59) },
        { session_id: "cs_5", preview: "[withheld: github-token]", last_at: ago(40) },
      ],
      total: 57,
    };
    open();
    await row("One");
    const groups = list().getAllByRole("region").map((g) => [g.getAttribute("aria-label"), within(g).getAllByRole("link").map((a) => a.textContent)]);
    expect(groups).toEqual([["Today", ["One", "Two"]], ["Yesterday", ["Three"]], ["Earlier", ["Four", "Title hidden: it may hold a password or key"]]]);
    const times = [...document.querySelectorAll("[data-chat-list] time")].map((x) => x.textContent);
    expect(times.slice(0, 3)).toEqual(["12:02 AM", "12:01 AM", "11:59 PM"]);
    expect(times[3]).toMatch(/^[A-Z][a-z]{2} \d+$/);
    expect(list().getByText("The newest 5 of 57 chats.")).toBeTruthy();
    expect(current()).toEqual([]);
  });

  it("marks each title as its row's line and does not centre the row, so Remove is level with the title, not the time", async () => {
    open();
    const title = await row("Chat A?");
    expect(title.hasAttribute("data-row-title")).toBe(true);
    expect(title.closest("li")!.className).not.toMatch(/(^|\s)items-center/);
  });

  it("with no chats says so in one sentence, with New chat above it", async () => {
    fake.recent = { chats: [], total: 0 };
    open();
    expect(await list().findByText("No chats yet.", {}, SLOW)).toBeTruthy();
    expect(list().getByRole("button", { name: "New chat" })).toBeTruthy();
    expect(list().queryByRole("link")).toBeNull();
  });
});

describe("opening a chat", () => {
  it("shows its messages, marks it, and the next send continues its session", async () => {
    open();
    fireEvent.click(await row("Chat B?"));
    expect(await screen.findByText("Answer B.", {}, SLOW)).toBeTruthy();
    expect(current()).toEqual(["Chat B?"]);
    expect(location.search).toBe("?session=cs_b");
    await ask("And now?");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body).toEqual({ session_id: "cs_b", text: "And now?" });
  });

  it("a reload shows the same chat, and New chat takes it off the address", async () => {
    open("/app/chat?session=cs_a");
    expect(await screen.findByText("Answer A.", {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(current()).toEqual(["Chat A?"]), SLOW);
    cleanup();
    open(location.pathname + location.search);
    expect(await screen.findByText("Answer A.", {}, SLOW)).toBeTruthy();
    expect(read).toEqual(["cs_a", "cs_a"]);
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByText("What should we do?", {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(location.search).toBe(""));
  });

  it("a chat just started is in the address too, so a reload keeps it", async () => {
    open();
    await ask("Hi");
    await screen.findByText("This is a build task.", {}, SLOW);
    await waitFor(() => expect(location.search).toBe("?session=cs_1"));
  });

  it("a chat that cannot be read says so; Retry reads it again", async () => {
    const works = transcript;
    transcript = () => json(500, { error: "x" });
    open();
    fireEvent.click(await row("Chat A?"));
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toContain("Could not load: this chat");
    transcript = works;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Answer A.", {}, SLOW)).toBeTruthy();
  });

  it("an address with no stored chat opens the start screen with a new chat", async () => {
    open("/app/chat?session=cs_gone");
    expect(await screen.findByText("What should we do?", {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(location.search).toBe(""));
  });

  it("drops the item the last chat was opened on, so the next message is not about it", async () => {
    open("/app/chat?item=wi_item_abc123");
    fireEvent.click(await row("Chat A?"));
    await screen.findByText("Answer A.", {}, SLOW);
    expect(location.search).toBe("?session=cs_a");
  });

  it("text typed in an empty chat comes along; a chat's own draft stays with it, and its images go", async () => {
    open();
    fireEvent.change(await field(), { target: { value: "typed first" } });
    fireEvent.click(await row("Chat A?"));
    await screen.findByText("Answer A.", {}, SLOW);
    expect((await field()).value).toBe("typed first");
    fireEvent.change(await picker(), { target: { files: [png("a.png")] } });
    await screen.findByRole("button", { name: "Remove a.png" }, SLOW);
    fireEvent.click(await row("Chat B?"));
    await screen.findByText("Answer B.", {}, SLOW);
    await waitFor(async () => expect((await field()).value).toBe(""));
    expect(screen.queryByRole("button", { name: "Remove a.png" })).toBeNull();
    fireEvent.click(await row("Chat A?"));
    await waitFor(async () => expect((await field()).value).toBe("typed first"), SLOW);
  });
});

describe("switching while an answer streams", () => {
  it("the answer lands in the chat it was asked in, not the open one", async () => {
    streams = [];
    open("/app/chat?session=cs_a");
    await screen.findByText("Answer A.", {}, SLOW);
    await ask("More?");
    await waitFor(() => expect(streams).toHaveLength(1), SLOW);
    act(() => streams![0]!.text("Part one"));
    await screen.findByText("Part one", {}, SLOW);
    fireEvent.click(await row("Chat B?"));
    await screen.findByText("Answer B.", {}, SLOW);
    // B is free to ask in; A goes on and says so in its row.
    expect(screen.queryByText("Part one")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect((await row("Chat A?")).closest("li")!.textContent).toContain("Answering…");
    expect(streams![0]!.signal.aborted).toBe(false);
    await ask("In B?");
    await waitFor(() => expect(streams).toHaveLength(2), SLOW);
    expect(streams![1]!.body.session_id).toBe("cs_b");
    streams![0]!.done("cs_a", "Part one, part two.");
    await waitFor(async () => expect((await row("Chat A?")).closest("li")!.textContent).not.toContain("Answering…"), SLOW);
    expect(screen.queryByText("Part one, part two.")).toBeNull();
    streams![1]!.done("cs_b", "Only for B.");
    await screen.findByText("Only for B.", {}, SLOW);
    fireEvent.click(await row("Chat A?"));
    await screen.findByText("Part one, part two.", {}, SLOW);
    expect(said().getAllByRole("listitem").filter((li) => li.dataset.from === "you")).toHaveLength(2);
    expect(screen.queryByText("Only for B.")).toBeNull();
  });

  it("New chat leaves a first answer running: its row opens it again before the server lists it", async () => {
    streams = [];
    open();
    await ask("Brand new?");
    await waitFor(() => expect(streams).toHaveLength(1), SLOW);
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await screen.findByText("What should we do?", {}, SLOW);
    expect(streams![0]!.signal.aborted).toBe(false);
    const waiting = await row("Brand new?");
    expect(waiting.closest("li")!.textContent).toContain("Answering…");
    fireEvent.click(waiting);
    streams![0]!.done("cs_new", "Done now.");
    await screen.findByText("Done now.", {}, SLOW);
    await waitFor(() => expect(location.search).toBe("?session=cs_new"));
    // Once the server lists it there is still one row.
    expect(list().getAllByRole("link", { name: "Brand new?" })).toHaveLength(1);
  });
});

describe("below 1024px", () => {
  it("the list opens from a button in a panel, and picking a chat closes it", async () => {
    window.innerWidth = 820;
    open();
    await field();
    expect(screen.queryByRole("navigation", { name: "Recent chats" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Recent chats" }));
    const panel = within(await screen.findByRole("dialog", { name: "Recent chats" }, SLOW));
    expect(panel.getByRole("button", { name: "New chat" })).toBeTruthy();
    fireEvent.click(await panel.findByRole("link", { name: "Chat A?" }, SLOW));
    expect(await screen.findByText("Answer A.", {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
