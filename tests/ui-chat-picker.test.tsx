// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DECLARATIONS } from "../src/api/index.js";
import { SLOW, ask, fake, field, json, page, sendButton } from "./ui-chat-fake.js";

// The message box's picker (design 09-dashboard-chat-composer): `/` commands, `@` items, pages and files, `$` skills.
// The faked answers have the shape the real routes give (feature map, settings.capabilities, items.list, contexts.files).

const COMMANDS_MODULE = "../web/src/views/chat-commands.js";
const { COMMANDS: LISTED } = (await import(/* @vite-ignore */ COMMANDS_MODULE)) as { COMMANDS: { id: string; words: string }[] };
const PAGES_MODULE = "../web/src/pages.js";
const { PAGES } = (await import(/* @vite-ignore */ PAGES_MODULE)) as { PAGES: { path: string }[] };

const ONE = "wi_5a15722e4c6a4279962d2dd090a9d938", TWO = "wi_404c2eafa1f449dba08374e1e6f304e1";
const summary = (c: (typeof DECLARATIONS)[number]) => ({ id: c.id, area: c.area, description: c.description, permission: c.permission, method: c.method, path: c.path });
// `zebra.list` stands for a capability added later, with no words of the owner's.
const COMMANDS = [...DECLARATIONS.map(summary), { id: "zebra.list", area: "zebra", description: "The zebras", permission: "read", method: "GET", path: "/api/v1/zebra" }];
const names = () => screen.getAllByRole("option").map((o) => o.firstElementChild!.textContent);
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
  it("opens on the daily commands, in the owner's order, in plain words", async () => {
    page();
    const box = await type("/");
    await option(/^What needs me/);
    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(names()).toEqual(["What needs me", "How’s it going", "Add a task", "What merged today", "Spend", "Schedules"]);
  });

  it("shows no capability id, in no row nor its tooltip, also when the id is what was typed", async () => {
    page();
    const box = await type("/");
    await option(/^Spend/);
    const ids = COMMANDS.map((c) => c.id);
    const seen = new Set<string>();
    for (const word of ["", ...ids]) {
      fireEvent.change(box, { target: { value: `/${word}` } });
      for (const o of screen.queryAllByRole("option")) {
        seen.add(o.firstElementChild!.textContent!);
        expect(ids.filter((id) => `${o.textContent} ${o.title}`.includes(id))).toEqual([]);
        expect(o.children[1]!.textContent).not.toBe("");
      }
    }
    expect(seen.size).toBe(LISTED.length);
    fireEvent.change(box, { target: { value: "/zebra" } });
    expect(await screen.findByText("No command matches “zebra”.", {}, SLOW)).toBeTruthy();
  });

  it("letters a name holds find by name only, else by what the commands do, else by the API name", async () => {
    page();
    const box = await type("/task");
    await option(/^My tasks/);
    expect(names().sort()).toEqual(["Add a task", "My tasks"]);
    fireEvent.change(box, { target: { value: "/midnight" } });
    expect(names()).toEqual(["What merged today"]);
    fireEvent.change(box, { target: { value: "/spend.read" } });
    expect(names()).toEqual(["Spend"]);
  });

  it("a read is never asked about: the pick sends it, the conversation shows its name, the words beside it stay", async () => {
    page();
    const box = await type("later /spend");
    await waitFor(() => expect(chosen(box)).toMatch(/^Spend/), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual(["Command: /spend.read\n\nSpend"]), SLOW);
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(document.querySelector("[data-from=you] p")?.textContent).toBe("Spend");
    await waitFor(() => expect(box.value).toBe("later "));
  });

  it("a read picked while an answer is on its way waits for it, then goes by itself", async () => {
    const base = fetch;
    let finish: (r: Response) => void = () => {};
    let first = true;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send") || !first) return base(url, init);
      first = false;
      return new Promise<Response>((r) => (finish = r));
    }));
    page();
    await ask("Hello");
    await screen.findByRole("button", { name: "Stop" }, SLOW);
    await type("/schedules");
    fireEvent.click(await option(/^Schedules/));
    const row = within(await confirmRow("Schedules"));
    expect(row.getByText("Comes next, when this answer is done.")).toBeTruthy();
    expect(row.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(fake.sends).toHaveLength(0);
    finish(json(200, fake.sendBody));
    await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual(["Command: /schedules.list\n\nSchedules"]), SLOW);
  });

  it("a write still asks, in words, and only Confirm sends it: by the registry's method, not by a list", async () => {
    const was = COMMANDS.map((c) => c.method);
    // The same read, declared as a POST, asks too.
    COMMANDS.find((c) => c.id === "spend.read")!.method = "POST";
    try {
      page();
      const box = await type("later /stop");
      await option(/^Stop all agents/);
      fireEvent.keyDown(box, { key: "Enter" });
      const row = within(await confirmRow("Stop all agents?"));
      const confirm = row.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
      await waitFor(() => expect(confirm.disabled).toBe(false), SLOW);
      expect(fake.sends).toHaveLength(0);
      fireEvent.click(confirm);
      await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual(["Command: /pauses.stop-agents\n\nStop all agents"]), SLOW);
      await waitFor(() => expect(box.value).toBe("later "));
      await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
      await type("/spend");
      fireEvent.click(await option(/^Spend/));
      await confirmRow("Spend?");
      expect(fake.sends).toHaveLength(1);
    } finally {
      COMMANDS.forEach((c, i) => (c.method = was[i]!));
    }
  });

  it("Add a task takes the task from the message box and asks before it is sent", async () => {
    page();
    const box = await type("/add");
    fireEvent.click(await option(/^Add a task/));
    const row = within(await confirmRow("Add a task"));
    expect(row.getByText("Type it below, then press Enter.")).toBeTruthy();
    expect((row.getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(box);
    fireEvent.keyDown(box, { key: "Enter" });
    await type("Buy milk tomorrow");
    const asked = within(await confirmRow("Add this task?"));
    expect(asked.getByText("Buy milk tomorrow")).toBeTruthy();
    const confirm = asked.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false), SLOW);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(document.activeElement).toBe(confirm);
    expect(fake.sends).toHaveLength(0);
    fireEvent.click(confirm);
    await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual(["Add a task: Buy milk tomorrow"]), SLOW);
    await waitFor(() => expect(box.value).toBe(""));
  });

  it.each([
    ["/dismiss", /^Dismiss an alarm/, "Dismiss this alarm?", "pauses.dismiss-alarm", "Dismiss an alarm", "the nightly alarm"],
    ["/change", /^Change an automatic approval/, "Change this automatic approval?", "standing.write", "Change an automatic approval", "merge limit 5"],
  ])("%s takes the owner's words and sends them only after Confirm", async (typed, name, ask, id, title, words) => {
    page();
    const box = await type(typed);
    fireEvent.click(await option(name));
    await confirmRow(title);
    await type(words);
    const asked = within(await confirmRow(ask));
    expect(asked.getByText(words)).toBeTruthy();
    const confirm = asked.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false), SLOW);
    expect(fake.sends).toHaveLength(0);
    fireEvent.click(confirm);
    await waitFor(() => expect(fake.sends.map((s) => s.body.text)).toEqual([`Command: /${id}\n\n${title}: ${words}`]), SLOW);
    await waitFor(() => expect(box.value).toBe(""));
  });

  it("Approve and Reject improvement take the improvement's words, carry the API's verdict word, and send only at Confirm", async () => {
    for (const [name, ask, verdict] of [
      ["Approve improvement", "Approve this improvement?", "promote"],
      ["Reject improvement", "Reject this improvement?", "reject"],
    ] as const) {
      page();
      const box = await type("/improvement");
      fireEvent.click(await option(new RegExp(`^${name}`)));
      expect(fake.sends).toHaveLength(0);
      await confirmRow(name);
      fireEvent.keyDown(box, { key: "Enter" });
      await type("Faster tests");
      const asked = within(await confirmRow(ask));
      const confirm = asked.getByRole("button", { name: "Confirm" }) as HTMLButtonElement;
      await waitFor(() => expect(confirm.disabled).toBe(false), SLOW);
      expect(fake.sends).toHaveLength(0);
      fireEvent.click(confirm);
      await waitFor(() => expect(fake.sends).toHaveLength(1), SLOW);
      const text = fake.sends[0]!.body.text;
      expect(text).toContain("Command: /proposals.verdict");
      expect(text.endsWith(`${name}: Faster tests\nverdict: ${verdict}`)).toBe(true);
      expect(text).not.toContain("csrf");
      document.body.innerHTML = "";
      fake.sends.length = 0;
    }
  });

  it("Cancel and Escape drop it and send nothing, and the focus goes back to the message box", async () => {
    page();
    for (const leave of [(r: HTMLElement) => fireEvent.click(within(r).getByRole("button", { name: "Cancel" })), (r: HTMLElement) => fireEvent.keyDown(r, { key: "Escape" })]) {
      const box = await type("/stop");
      fireEvent.click(await option(/^Stop all agents/));
      leave(await confirmRow("Stop all agents?"));
      expect(screen.queryByRole("group", { name: "Stop all agents?" })).toBeNull();
      expect(document.activeElement).toBe(box);
    }
    const box = await type("/add");
    fireEvent.click(await option(/^Add a task/));
    await confirmRow("Add a task");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Add a task" })).toBeNull();
    expect(fake.sends).toHaveLength(0);
  });

  it("the Enter that picked it, still held down, does not confirm it", async () => {
    page();
    const box = await type("/stop");
    await option(/^Stop all agents/);
    fireEvent.keyDown(box, { key: "Enter" });
    const confirm = within(await confirmRow("Stop all agents?")).getByRole("button", { name: "Confirm" });
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
  });

  it("each listed command is declared, and not one that only a paired source can call", () => {
    const ids = new Set(DECLARATIONS.filter((c) => c.permission !== "source").map((c) => c.id));
    expect(LISTED.filter((c) => !ids.has(c.id))).toEqual([]);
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

  it("the empty message box says what it takes", async () => {
    page();
    expect((await field()).placeholder).toBe("Ask, or type / for commands, @ for a task");
  });
});
