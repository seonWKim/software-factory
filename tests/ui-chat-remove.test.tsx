// @vitest-environment jsdom
// Removing a chat from the Chat page's list (web/src/views/chat-recent.tsx, design 09-dashboard-chat): the question
// first, then the row, the page, the address and Continue your last chat let go of it, and the focus stays in the list.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPage, SLOW, TOKEN, ask, fake, json, wrap } from "./ui-chat-fake.js";

const AT = new Date().toISOString();
let removes: { token: string | null; session_id: string }[];
let answer: () => Response;

beforeEach(() => {
  removes = [];
  answer = () => {
    const id = removes.at(-1)!.session_id;
    fake.recent = { chats: fake.recent.chats.filter((c) => c.session_id !== id), total: fake.recent.total - 1 };
    return json(200, { removed: true });
  };
  fake.recent = { chats: ["a", "b", "c"].map((x, i) => ({ session_id: `cs_${x}`, preview: `Chat ${x.toUpperCase()}?`, last_at: new Date(Date.parse(AT) - i).toISOString() })), total: 3 };
  const base = fetch;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (new URL(url, "http://127.0.0.1").pathname !== "/api/v1/chats/remove") return base(url, init);
    removes.push({ token: new Headers(init!.headers).get("x-csrf-token"), ...(JSON.parse(String(init!.body)) as { session_id: string }) });
    return Promise.resolve(answer());
  }));
});
afterEach(() => void (window.innerWidth = 1024));

const open = (path = "/app/chat") => {
  cleanup();
  history.replaceState(null, "", path);
  render(wrap(createElement(ChatPage)));
};
const list = () => within(screen.getByRole("navigation", { name: "Recent chats" }));
const titles = () => list().queryAllByRole("link").map((a) => a.textContent);
const removeButton = (title: string) => list().findByRole("button", { name: `Remove chat “${title}”` }, SLOW);
const dialog = () => within(screen.getByRole("dialog"));
const confirm = () => fireEvent.click(dialog().getByRole("button", { name: "Remove" }));
/** Asks to remove `title` as a person does: the button has the focus when it is pressed. */
const press = async (title: string) => {
  const b = await removeButton(title);
  b.focus();
  fireEvent.click(b);
};

describe("removing a chat", () => {
  it("asks first, naming the chat; Cancel removes nothing and gives the focus back", async () => {
    open();
    await press("Chat B?");
    expect(screen.getByRole("dialog", { name: "Remove “Chat B?”" }).textContent).toContain("cannot be undone");
    fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(await removeButton("Chat B?"));
    expect(removes).toEqual([]);
    expect(titles()).toHaveLength(3);
  });

  it("the row goes and the focus moves to the next chat, the one before at the end, New chat when none is left", async () => {
    open();
    const focused = () => document.activeElement?.textContent;
    await press("Chat B?");
    confirm();
    await waitFor(() => expect(titles()).toEqual(["Chat A?", "Chat C?"]), SLOW);
    expect(removes).toEqual([{ token: TOKEN, session_id: "cs_b" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(focused()).toBe("Chat C?");
    await press("Chat C?");
    confirm();
    await waitFor(() => expect(focused()).toBe("Chat A?"), SLOW);
    await press("Chat A?");
    confirm();
    await waitFor(() => expect(focused()).toBe("New chat"), SLOW);
    expect(titles()).toEqual([]);
  });

  it("the open chat gives way to a new one, off the address; another open chat stays", async () => {
    open("/app/chat?session=cs_a");
    await screen.findByText("A build task.", {}, SLOW);
    await press("Chat B?");
    confirm();
    await waitFor(() => expect(titles()).toEqual(["Chat A?", "Chat C?"]), SLOW);
    expect(screen.getByText("A build task.")).toBeTruthy();
    expect(location.search).toBe("?session=cs_a");
    await press("Chat A?");
    confirm();
    expect(await screen.findByText("What should we do?", {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(location.search).toBe(""));
    expect(titles()).toEqual(["Chat C?"]);
    // The next message starts a chat of its own, never the removed one's.
    await ask("Hello");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.session_id).toBeUndefined();
  });

  it("Continue your last chat opens the newest chat left, not the removed one", async () => {
    open();
    await screen.findByRole("button", { name: "Continue your last chat" }, SLOW);
    await press("Chat A?");
    confirm();
    await waitFor(() => expect(titles()).toEqual(["Chat B?", "Chat C?"]), SLOW);
    fireEvent.click(await screen.findByRole("button", { name: "Continue your last chat" }, SLOW));
    await waitFor(() => expect(location.search).toBe("?session=cs_b"), SLOW);
  });

  it("a refusal stays in the dialog in the server's words, and the chat stays", async () => {
    answer = () => json(409, { error: "This chat is still answering." });
    open("/app/chat?session=cs_a");
    await screen.findByText("A build task.", {}, SLOW);
    await press("Chat A?");
    confirm();
    expect((await dialog().findByRole("alert", {}, SLOW)).textContent).toBe("This chat is still answering.");
    expect(titles()).toHaveLength(3);
    expect(screen.getByText("A build task.")).toBeTruthy();
  });

  it("works from the panel below 1024px, which stays open", async () => {
    window.innerWidth = 390;
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Recent chats" }, SLOW));
    const panel = within(screen.getByRole("dialog", { name: "Recent chats" }));
    fireEvent.click(await panel.findByRole("button", { name: "Remove chat “Chat A?”" }, SLOW));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove “Chat A?”" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(panel.getAllByRole("link").map((a) => a.textContent)).toEqual(["Chat B?", "Chat C?"]), SLOW);
    expect(screen.getByRole("dialog", { name: "Recent chats" })).toBeTruthy();
  });
});
