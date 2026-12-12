// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DECLARATIONS } from "../src/api/index.js";
import { SLOW, ask, fake, field, json, page, sendButton } from "./ui-chat-fake.js";

// The message box's picker (design 09-dashboard-chat-composer): `/` commands, `@` items, pages and files, `$` skills.
// The faked answers have the shape the real routes give (feature map, settings.capabilities, items.list, contexts.files).

const PICKER_MODULE = "../web/src/views/chat-picker.js";
const { OFTEN_USED } = (await import(/* @vite-ignore */ PICKER_MODULE)) as { OFTEN_USED: string[] };
const PAGES_MODULE = "../web/src/pages.js";
const { PAGES } = (await import(/* @vite-ignore */ PAGES_MODULE)) as { PAGES: { path: string }[] };

const ONE = "wi_5a15722e4c6a4279962d2dd090a9d938", TWO = "wi_404c2eafa1f449dba08374e1e6f304e1";
const summary = (c: (typeof DECLARATIONS)[number]) => ({ id: c.id, area: c.area, description: c.description, permission: c.permission, method: c.method, path: c.path });
const COMMANDS = DECLARATIONS.map(summary);
const skill = (name: string, state: "ok" | "changed" = "ok") => ({
  kind: "skill", id: `skill:${name}`, name, detail: "/home/o/.claude/skills", enabled: state === "ok", roles: [], last_used: null,
  description: state === "ok" ? `Does ${name}.` : null, imported: { source: "claude", path: `/home/o/.claude/skills/${name}/SKILL.md`, state },
});
const TOO_LONG = "“big” can’t be sent: it has 16,001 characters, and a skill takes at most 16,000. Remove it to go on.";

beforeEach(() => {
  const base = fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/feature-map/capabilities") return json(200, { capabilities: COMMANDS });
    if (u.pathname === "/api/v1/items") return json(200, { total: 2, facets: {}, counts: {}, items: [
      { id: ONE, title: "Chat: read the repo", state_label: "Ready to merge", stage: "REVIEW" }, { id: TWO, title: "챗 화면 고치기", state_label: "Needs approval", stage: "SPEC" },
    ] });
    if (u.pathname === "/api/v1/contexts/files") return json(200, { files: [{ context: "brain", path: "notes/repo-plan.md" }].filter((f) => f.path.includes(u.searchParams.get("q") ?? "")) });
    if (u.pathname === "/api/v1/settings/capabilities") return json(200, { roles: [], capabilities: [
      skill("design"), skill("big"), skill("old", "changed"), { kind: "tool", id: "tool:read_file", name: "read_file", detail: "Reads", enabled: true, roles: [], last_used: null },
    ] });
    if (u.pathname === "/api/v1/plugins/skills/text") return u.searchParams.get("name") === "big" ? json(400, { error: TOO_LONG }) : json(200, { name: "design", text: "Keep it calm." });
    return base(url, init);
  }));
});

/** Types `text` at the end of the message box, as the browser does: the value, the caret, then the input event. */
const type = async (text: string) => {
  const box = await field();
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: box.value + text } });
  return box;
};
const list = () => screen.findByRole("listbox", {}, SLOW);
const option = (name: RegExp) => screen.findByRole("option", { name }, SLOW);
const chosen = (box: HTMLElement) => document.getElementById(box.getAttribute("aria-activedescendant") ?? "")?.textContent;
const confirmRow = (name: string) => screen.findByRole("group", { name }, SLOW);

describe("/ commands", () => {
  it("lists the registry's commands, without the ones only a paired source can call", async () => {
    page();
    const box = await type("/");
    const all = within(await list());
    await option(/^overview\.brief/);
    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(all.getAllByRole("option")).toHaveLength(COMMANDS.filter((c) => c.permission !== "source").length);
    expect(all.queryByRole("option", { name: /^activity\.ingest/ })).toBeNull();
  });

  it("letters a name holds find by name only, else by what the commands do", async () => {
    page();
    const all = await type("/tasks");
    await option(/^tasks\.list/);
    expect(screen.getAllByRole("option").filter((o) => !o.textContent!.startsWith("tasks."))).toEqual([]);
    fireEvent.change(all, { target: { value: "/digest" } });
    await option(/^overview\.brief/);
    fireEvent.change(all, { target: { value: "" } });
    const box = await type("/tasks.cr");
    await waitFor(() => expect(chosen(box)).toMatch(/^tasks\.create/), SLOW);
  });

  it("a pick asks first, and only Confirm sends it; the words beside it stay", async () => {
    page();
    const box = await type("later /items.list");
    await option(/^items\.list/);
    fireEvent.keyDown(box, { key: "Enter" });
    const row = within(await confirmRow("Run items.list?"));
    expect(box.value).toBe("later ");
    expect(fake.sends).toHaveLength(0);
    const confirm = row.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false), SLOW);
    fireEvent.click(confirm);
    await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual(["/items.list"]), SLOW);
    await waitFor(() => expect(box.value).toBe("later "));
    expect(screen.queryByRole("group", { name: "Run items.list?" })).toBeNull();
  });

  it("Cancel and Escape drop it and send nothing, and the focus goes back to the message box", async () => {
    page();
    for (const leave of [(r: HTMLElement) => fireEvent.click(within(r).getByRole("button", { name: "Cancel" })), (r: HTMLElement) => fireEvent.keyDown(r, { key: "Escape" })]) {
      const box = await type("/items.list");
      fireEvent.click(await option(/^items\.list/));
      leave(await confirmRow("Run items.list?"));
      expect(screen.queryByRole("group", { name: "Run items.list?" })).toBeNull();
      expect(document.activeElement).toBe(box);
    }
    expect(fake.sends).toHaveLength(0);
  });

  it("the Enter that picked it, still held down, does not confirm it", async () => {
    page();
    const box = await type("/items.list");
    await option(/^items\.list/);
    fireEvent.keyDown(box, { key: "Enter" });
    const confirm = within(await confirmRow("Run items.list?")).getByRole("button", { name: "Confirm" });
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
  });

  it("each often used command is declared", () => {
    const ids = new Set(DECLARATIONS.map((c) => c.id));
    expect(OFTEN_USED.filter((id) => !ids.has(id))).toEqual([]);
  });
});

describe("@ items, pages and files", () => {
  it("an item picked by its title puts its id in the message and names the title; the model gets the id", async () => {
    page();
    const box = await type("Why does @챗");
    await option(/챗 화면 고치기/);
    fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe(`Why does @${TWO} `);
    expect(await screen.findByText("About: 챗 화면 고치기")).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fake.sends[0]?.body.text).toBe(`Why does @${TWO}`), SLOW);
  });

  it("a context file puts its context and path, a page its path; every page is offered", async () => {
    page();
    const box = await type("@plan");
    fireEvent.click(await option(/repo-plan\.md/));
    expect(box.value).toBe("@brain/notes/repo-plan.md ");
    await type("@page:");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(PAGES.length), SLOW);
    fireEvent.click(await option(/^Calendar/));
    expect(box.value).toBe("@brain/notes/repo-plan.md @page:calendar ");
  });
});

describe("$ skills", () => {
  it("lists skills only, and a pick adds its text as a chip, sent as a fenced block", async () => {
    page();
    const box = await type("Check this $");
    await option(/^design/);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["designDoes design.", "bigDoes big.", "oldChanged since it was imported. Refresh it in Plugins."]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("design (skill)")).toBeTruthy();
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fake.sends[0]?.body.text).toBe("design (skill)\n```\nKeep it calm.\n```\n\nCheck this"), SLOW);
  });

  it("a skill that is too long says so under its chip and is not sent; a changed one cannot be picked", async () => {
    page();
    const box = await type("Hi $big");
    await option(/^big/);
    fireEvent.keyDown(box, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe(TOO_LONG);
    await type("$old");
    fireEvent.click(await option(/^old/));
    expect(box.value).toBe("Hi $old");
    fireEvent.change(box, { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fake.sends[0]?.body.text).toBe("Hi"), SLOW);
  });
});

describe("the keys", () => {
  it("the arrows move round the list; the first row is chosen at first", async () => {
    page();
    const box = await type("@");
    await waitFor(() => expect(chosen(box)).toMatch(/^Chat: read the repo/), SLOW);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(chosen(box)).toMatch(/^챗/);
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(chosen(box)).toMatch(/repo-plan/);
  });

  it("keys pressed while Korean is being composed pick, move and close nothing", async () => {
    page();
    const box = await type("@챗");
    await option(/챗/);
    for (const key of ["Enter", "Tab", "ArrowDown", "Escape"]) fireEvent.keyDown(box, { key, isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(box.value).toBe("@챗");
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(fake.sends).toHaveLength(0);
  });

  it("Escape closes the list and does not stop an answer; the next one does; the same word does not open it again", async () => {
    const base = fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => (String(url).includes("/api/v1/chat/send") ? new Promise<Response>(() => {}) : base(url, init))));
    page();
    await ask("Hello");
    await screen.findByRole("button", { name: "Stop" }, SLOW);
    const box = await type("@re");
    await list();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    await type("p");
    expect(screen.queryByRole("listbox")).toBeNull();
    await type(" @");
    await list();
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
  });

  it("with no match the list says so, and Enter sends the message", async () => {
    page();
    const box = await type("/zzz");
    expect(await screen.findByText("No command matches “zzz”.", {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fake.sends[0]?.body.text).toBe("/zzz"), SLOW);
  });

  it("only /, @ and $ at the start of a word open it: no ! picker, and not a path, an amount or an address", async () => {
    page();
    const box = await field();
    for (const text of ["!", "! ls", "a/b", "/Users/me", "$5", "me@host", "@one two"]) {
      fireEvent.change(box, { target: { value: text } });
      await act(() => new Promise((r) => setTimeout(r, 10)));
      expect([text, box.getAttribute("aria-expanded")]).toEqual([text, "false"]);
    }
  });

  it("the message box names the three signs", async () => {
    page();
    expect((await field()).placeholder).toBe("/command · @item · $skill");
  });
});
