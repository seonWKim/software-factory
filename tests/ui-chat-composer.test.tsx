// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App, RunnersTab, SLOW, fake, json, wrap, page, field, sendButton, ask, png, b64, form, picker } from "./ui-chat-fake.js";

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
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    await waitFor(() => expect(cachedDraft(c)).toBe(""));
    await waitFor(async () => expect((await field()).value).toBe(""));
  });

  it("is emptied by New chat, in the composer and in the cache", async () => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    open(c);
    fireEvent.change(await field(), { target: { value: "not sent" } });
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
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

describe("a draft in the address (?draft=)", () => {
  const cached = (c: QueryClient) => (c.getQueryData(["chat", "conversation"]) as { draft?: string } | undefined)?.draft ?? "";
  const open = (query: string, draft?: string) => {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (draft !== undefined) c.setQueryData(["chat", "conversation"], { said: [], draft });
    history.replaceState(null, "", `/app/chat?${query}`);
    render(wrap(createElement(App), c));
    return c;
  };

  it("fills the empty composer, takes the focus and sends nothing", async () => {
    const c = open(`draft=${encodeURIComponent("Which tasks did you finish this week?")}`);
    await waitFor(async () => expect((await field()).value).toBe("Which tasks did you finish this week?"));
    expect(document.activeElement).toBe(await field());
    expect(cached(c)).toBe("Which tasks did you finish this week?");
    // The session's token is in, so the page could send: it waits for the owner.
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.sends).toHaveLength(0);
    // Chat keeps no visible title.
    expect(screen.getByRole("heading", { level: 1 }).className).toBe("sr-only");
  });

  it("leaves the address once read, so coming back to the page never fills it again; the other parameters stay", async () => {
    open("item=wi_item_abc123&draft=What+is+this");
    await waitFor(async () => expect((await field()).value).toBe("What is this"));
    expect(location.search).toBe("?item=wi_item_abc123");
  });

  it("never replaces text that is already in the composer", async () => {
    const c = open("draft=from+a+link", "half a thought");
    expect((await field()).value).toBe("half a thought");
    await new Promise((r) => setTimeout(r, 50));
    expect((await field()).value).toBe("half a thought");
    expect(cached(c)).toBe("half a thought");
  });

  it("goes into the composer of the chat the address names, which still opens", async () => {
    open("session=cs_ok&draft=and+then");
    await screen.findByText("A build task.", {}, SLOW);
    expect((await field()).value).toBe("and then");
    expect(fake.sends).toHaveLength(0);
  });

  it("is plain text: markup stays as typed, hidden characters are dropped, and only spaces fill nothing", async () => {
    open(`draft=${encodeURIComponent("<b>hi</b>\u202e\u200b\u{e0041}\nnext")}`);
    await waitFor(async () => expect((await field()).value).toBe("<b>hi</b>\nnext"));
    cleanup();
    const c = open("draft=%20%0A%E2%80%8B");
    expect((await field()).value).toBe("");
    expect(cached(c)).toBe("");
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
    expect(fake.sends).toHaveLength(0);
    expect(box.value).toBe("First line");
    // Enter's default (a new line) is held back when it sends.
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.text).toBe("First line");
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
    answer(json(200, fake.sendBody));
    await screen.findByText("This is a build task.", {}, SLOW);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(sendButton().disabled).toBe(false);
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
  const tray = () => screen.queryByRole("list", { name: "Files to send" });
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
    expect(screen.getByRole("button", { name: "Add images or text files" })).toBeTruthy();
    expect((await picker()).accept).toBe("image/png,image/jpeg,image/gif,image/webp,.txt,.md,.log,.json,.diff");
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
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body).toEqual({ text: "", images: [{ name: "chart.png", data: b64 }] });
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
      "“notes.pdf” can’t be sent: only png, jpeg, gif and webp images and txt, md, log, json and diff files can. Remove it to go on.",
    ]);
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.images!.map((i: { name: string }) => i.name)).toEqual(["a.png", "b.png", "c.png", "d.png", "e.png"]);
  });

  it("says in plain words which image the chat did not send, above the reply", async () => {
    fake.sendBody = { ...fake.sendBody, reply: "One image read.", images_withheld: ["key.png"] };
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


describe("text files in the composer", () => {
  const txt = (name: string, content: BlobPart = "hello") => new File([content], name, { type: "" });
  const chips = () => [...document.querySelectorAll("[data-text-chip]")].map((c) => c.textContent);

  it("paste, drop and the paperclip each add a chip with the name; Remove drops it", async () => {
    page();
    const box = await field();
    fireEvent.paste(box, { clipboardData: { files: [txt("a.txt")] } });
    fireEvent.drop(await form(), { dataTransfer: { types: ["Files"], files: [txt("b.md")] } });
    fireEvent.change(await picker(), { target: { files: [txt("c.log"), txt("d.json"), txt("e.diff")] } });
    await waitFor(() => expect(chips()).toEqual(["a.txt", "b.md", "c.log", "d.json", "e.diff"]), SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Remove b.md" }));
    expect(chips()).toEqual(["a.txt", "c.log", "d.json", "e.diff"]);
  });

  it("sends the name, a fence longer than any backtick run in the file, then the owner's text; images stay apart", async () => {
    page();
    await field();
    fireEvent.change(await picker(), { target: { files: [txt("n.md", "a ```` b\nline"), png("p.png")] } });
    await ask("What is this?");
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.text).toBe("n.md\n`````\na ```` b\nline\n`````\n\nWhat is this?");
    expect(fake.sends[0]!.body.images).toEqual([{ name: "p.png", data: b64 }]);
  });

  it("with only a text file, Send is on once it is read", async () => {
    page();
    await field();
    fireEvent.change(await picker(), { target: { files: [txt("only.txt", "x")] } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.text).toBe("only.txt\n```\nx\n```");
    expect(fake.sends[0]!.body.images).toBeUndefined();
  });

  it("text files take no image slot: five text files and five images all send", async () => {
    page();
    await field();
    const texts = ["a", "b", "c", "d", "e"].map((n) => txt(`${n}.txt`, n));
    const images = ["f", "g", "h", "i", "j"].map((n) => png(`${n}.png`));
    fireEvent.change(await picker(), { target: { files: texts } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.change(await picker(), { target: { files: images } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    expect(screen.queryAllByRole("alert")).toEqual([]);
    fireEvent.click(sendButton());
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.images!.map((i: { name: string }) => i.name)).toEqual(["f.png", "g.png", "h.png", "i.png", "j.png"]);
    expect(fake.sends[0]!.body.text).toContain("e.txt\n```\ne\n```");
  });

  it("names a .pdf, a file over 100 KB and a non-UTF-8 or NUL file, and sends none of them", async () => {
    page();
    await field();
    const files = [txt("notes.pdf"), txt("big.txt", new Uint8Array(100 * 1024 + 1).fill(97)), txt("bin.txt", new Uint8Array([0xff, 0xfe, 0x41])), txt("nul.log", "a\0b"), txt("ok.txt", "fine")];
    fireEvent.change(await picker(), { target: { files } });
    await waitFor(() => expect(chips()).toEqual(["ok.txt"]), SLOW);
    const alerts = (await screen.findAllByRole("alert", {}, SLOW)).map((a) => a.textContent ?? "");
    expect(alerts.some((a) => a.includes("“notes.pdf”") && a.includes("Remove it"))).toBe(true);
    expect(alerts.some((a) => a.includes("“big.txt”") && a.includes("100 KB"))).toBe(true);
    expect(alerts.some((a) => a.includes("“bin.txt”"))).toBe(true);
    expect(alerts.some((a) => a.includes("“nul.log”"))).toBe(true);
    fireEvent.click(sendButton());
    await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
    expect(fake.sends[0]!.body.text).toBe("ok.txt\n```\nfine\n```");
  });
});

describe("Escape in the composer", () => {
  /** A chat.send streaming one text piece and then staying open. */
  const holdOpen = () => {
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send")) return base(url, init);
      const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: "text", text: "Half an answer" })}\n`)) });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
    }));
  };

  it("stops a pending answer, keeps the text that arrived and holds the key's default back; an IME's Escape does not", async () => {
    holdOpen();
    page();
    const box = await field();
    fireEvent.change(box, { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
    await screen.findByText("Half an answer", {}, SLOW);
    fireEvent.keyDown(box, { key: "Escape", isComposing: true });
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(false);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect(screen.getByText("Half an answer")).toBeTruthy();
    expect(screen.getByText("You stopped this answer. What you see is all that was written. Ask again to get a full answer.")).toBeTruthy();
  });

  it("with nothing pending leaves the composer's text alone and sends nothing", async () => {
    page();
    const box = await field();
    fireEvent.change(box, { target: { value: "Keep me" } });
    expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(box.value).toBe("Keep me");
    expect(fake.sends).toHaveLength(0);
  });

  it("is named in the hint line", async () => {
    page();
    await field();
    expect(screen.getByText("Enter sends, Shift+Enter starts a new line. Escape stops an answer.")).toBeTruthy();
  });
});
