// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TasksView } from "../web/src/api.js";
import { SLOW, TOKEN, card, json, reset, row, s, show, show2, teardown, view } from "./ui-tasks-fixtures.js";

beforeEach(reset);
afterEach(teardown);

// Quick add and the submit key (design 02-tasks, quick add and tasks_add_key).

describe("quick add", () => {
  const field = () => screen.getByRole("textbox", { name: "Add a task" }) as HTMLInputElement;
  const type = (v: string) => fireEvent.change(field(), { target: { value: v } });
  const enter = () => fireEvent.submit(field().closest("form")!);

  it("Enter posts { id, words } with the token; the field clears, keeps focus and the new task shows", async () => {
    await show();
    s.answer = { status: 200, body: { id: "tk_new" } };
    type("pay rent friday p1 #home");
    s.current = view({ today: { overdue: [], due: [row("tk_rent", { title: "pay rent" })] } });
    enter();
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(s.posts[0]!.url).toBe("/api/v1/tasks");
    expect(new Headers(s.posts[0]!.init.headers).get("x-csrf-token")).toBe(TOKEN);
    const body = JSON.parse(String(s.posts[0]!.init.body));
    expect(body.words).toBe("pay rent friday p1 #home");
    expect(body.id).toMatch(/^tk_[A-Za-z0-9_-]{8,64}$/);
    await waitFor(() => expect(card("tk_rent")).not.toBeNull(), SLOW);
    await waitFor(() => expect(field().value).toBe(""));
    expect(document.activeElement).toBe(field());
  });

  it("on a project tab the POST carries the tab's project; on All projects it is { id, words }", async () => {
    await show();
    s.answer = { status: 200, body: { id: "tk_new" } };
    type("buy milk");
    enter();
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(Object.keys(JSON.parse(String(s.posts[0]!.init.body))).sort()).toEqual(["id", "words"]);
    cleanup();
    history.replaceState(null, "", "/app/tasks?project=home");
    s.current = view({ active_projects: [{ slug: "home", name: "Home" }] });
    s.filtered = { home: view({ active_projects: [{ slug: "home", name: "Home" }] }) };
    await show2();
    type("buy milk");
    enter();
    await waitFor(() => expect(s.posts).toHaveLength(2));
    expect(JSON.parse(String(s.posts[1]!.init.body))).toMatchObject({ words: "buy milk", project: "home" });
    history.replaceState(null, "", "/app/tasks");
  });

  it("a refusal shows its message beside the field, keeps the text and adds nothing; a retry sends the same id", async () => {
    await show();
    const before = document.querySelectorAll("[data-task]").length;
    s.answer = { status: 400, body: { error: "no title" } };
    type("p1");
    enter();
    expect((await screen.findByRole("alert", undefined, SLOW)).textContent).toBe("no title");
    expect(field().value).toBe("p1");
    expect(document.querySelectorAll("[data-task]")).toHaveLength(before);
    enter();
    await waitFor(() => expect(s.posts).toHaveLength(2));
    expect(JSON.parse(String(s.posts[1]!.init.body)).id).toBe(JSON.parse(String(s.posts[0]!.init.body)).id);
  });

  it("a network error shows its message and keeps the text", async () => {
    await show();
    const ok = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") throw new Error("offline");
      return ok(url, init);
    }));
    type("call bank");
    enter();
    expect((await screen.findByRole("alert", undefined, SLOW)).textContent).toBe("offline");
    expect(field().value).toBe("call bank");
  });

  it("the Add button submits, and Esc clears the field", async () => {
    await show();
    type("buy milk");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe("");
    type("buy milk");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(s.posts).toHaveLength(1));
  });

  describe("the submit key (tasks_add_key, design 02-tasks)", () => {
    const press = (over: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(field(), { key: "Enter", ...over });
    const layout = () => [field().className, field().closest("form")!.className, field().parentElement!.className];

    it("enter (the default, and with no add_key): Enter adds the task, ⌘Enter does not, and the hint says Enter", async () => {
      await show();
      const before = layout();
      expect(field().placeholder).toBe("e.g. rent tomorrow !1 #home, then Enter");
      expect(field().getAttribute("aria-keyshortcuts")).toBe("Enter");
      type("buy milk");
      press({ metaKey: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(s.posts).toHaveLength(0);
      press();
      await waitFor(() => expect(s.posts).toHaveLength(1));
      expect(JSON.parse(String(s.posts[0]!.init.body)).words).toBe("buy milk");
      expect(layout()).toEqual(before);
    });

    it("cmd-enter: ⌘Enter adds the task, plain Enter adds nothing, the hint says ⌘Enter, and the layout is the same", async () => {
      await show();
      const enterLayout = layout();
      cleanup();
      s.current = { ...view(), add_key: "cmd-enter" } as TasksView;
      await show();
      expect(field().placeholder).toBe("e.g. rent tomorrow !1 #home, then ⌘Enter");
      expect(field().getAttribute("aria-keyshortcuts")).toBe("Meta+Enter");
      expect(layout()).toEqual(enterLayout);
      type("buy milk");
      expect(press()).toBe(false); // the browser's own submit on Enter is prevented
      await new Promise((r) => setTimeout(r, 20));
      expect(s.posts).toHaveLength(0);
      expect(field().value).toBe("buy milk");
      press({ metaKey: true });
      await waitFor(() => expect(s.posts).toHaveLength(1));
      expect(JSON.parse(String(s.posts[0]!.init.body)).words).toBe("buy milk");
    });

    for (const add_key of ["enter", "cmd-enter"]) {
      it(`${add_key}: the Add button adds the task, and a refusal shows its reason beside the field and keeps the words`, async () => {
        s.current = { ...view(), add_key } as TasksView;
        await show();
        s.answer = { status: 400, body: { error: "no title" } };
        type("p1");
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        expect((await screen.findByRole("alert", undefined, SLOW)).textContent).toBe("no title");
        expect(field().value).toBe("p1");
        expect(s.posts).toHaveLength(1);
      });
    }
  });

  it("no longer hints at factory task add, and keeps the Build this line", async () => {
    await show();
    expect(document.body.textContent).not.toContain("factory task add");
    expect(document.body.textContent).toContain("Build this sends a task to the factory.");
  });

  describe("the live preview (design 09-dashboard-tasks)", () => {
    const PREVIEW = "/api/v1/tasks/preview?words=";
    const parsed = (over: Record<string, unknown>) => ({
      ok: true, title: "t", due_date: null, due_time: null, recurrence: null, projects: [], priority: null, list: null, duration_minutes: null, unread: [], ...over,
    });
    /** Answers GET /api/v1/tasks/preview from `answers` by words; records each asked words. */
    function stubPreview(answers: Record<string, unknown>) {
      const asked: string[] = [];
      const base = fetch;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith(PREVIEW)) {
          const words = decodeURIComponent(url.slice(PREVIEW.length));
          asked.push(words);
          return json(200, answers[words] ?? parsed({ title: words }));
        }
        return base(url, init);
      }));
      return asked;
    }
    const preview = () => document.querySelector<HTMLElement>("[data-quick-add-preview]");

    it("shows date, time, repeat, project and priority as parsed, and the every … words it did not understand, before submit", async () => {
      await show();
      const words = "review PRs every week +backend tomorrow 09:00";
      const asked = stubPreview({ [words]: parsed({ title: "review PRs every week", due_date: "2026-11-13", due_time: "09:00", projects: ["backend"], unread: ["every week"] }) });
      type(words);
      await waitFor(() => expect(preview()?.textContent).toContain("+backend"), SLOW);
      const text = preview()!.textContent!;
      for (const part of ["Date: Fri, Nov 13", "Time: 9:00 AM", "Repeat: none", "Project: +backend", "Priority: none", "Not understood, kept in the title: every week"]) {
        expect(text).toContain(part);
      }
      expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(text).not.toMatch(/\b\d{2}:\d{2}\b/);
      expect(asked).toEqual([words]);
      expect(s.posts).toHaveLength(0);
    });

    it("updates as the owner types: every week at the end shows as the repeat", async () => {
      await show();
      const words = "review PRs tomorrow every week";
      stubPreview({ [words]: parsed({ title: "review PRs", due_date: "2026-11-13", recurrence: "week", priority: 1 }) });
      type("review PRs");
      await waitFor(() => expect(preview()?.textContent).toContain("Repeat: none"), SLOW);
      type(words);
      await waitFor(() => expect(preview()?.textContent).toContain("Repeat: every week"), SLOW);
      expect(preview()!.textContent).toContain("Priority: !1");
      expect(preview()!.textContent).not.toContain("Not understood");
    });

    it("words the parser refuses show its reason in the preview; an empty field shows no preview", async () => {
      await show();
      stubPreview({ "standup 13pm": { ok: false, reason: "not a time: 13pm" } });
      type("standup 13pm");
      await waitFor(() => expect(preview()?.textContent).toContain("not a time: 13pm"), SLOW);
      type("");
      await waitFor(() => expect(preview()).toBeNull());
    });

    it("on a project tab with no +slug typed, the preview names the tab's project", async () => {
      history.replaceState(null, "", "/app/tasks?project=home");
      s.current = view({ active_projects: [{ slug: "home", name: "Home" }] });
      s.filtered = { home: view({ active_projects: [{ slug: "home", name: "Home" }] }) };
      await show2();
      stubPreview({});
      type("buy milk");
      await waitFor(() => expect(preview()?.textContent).toContain("Project: +home"), SLOW);
    });

    it("shows the list next to Project: none, and names the +slug form when #word is an active project's slug", async () => {
      s.current = view({ active_projects: [{ slug: "kitchen-remodel", name: "Kitchen remodel" }] });
      await show();
      const home = "rent tomorrow !1 #home";
      const kitchen = "Remodel kitchen #kitchen-remodel";
      const typed = "Remodel kitchen #kitchen-remodel +other";
      stubPreview({
        [home]: parsed({ title: "rent", list: "home", priority: 1 }),
        [kitchen]: parsed({ title: "Remodel kitchen", list: "kitchen-remodel" }),
        [typed]: parsed({ title: "Remodel kitchen", list: "kitchen-remodel", projects: ["other"] }),
      });
      type(home);
      await waitFor(() => expect(preview()?.textContent).toContain("List: #home"), SLOW);
      expect(preview()!.textContent).toContain("Project: none");
      expect(preview()!.textContent).not.toContain("Use +");
      type(kitchen);
      await waitFor(() => expect(preview()?.textContent).toContain("Use +kitchen-remodel to add it to the project"), SLOW);
      type(typed);
      await waitFor(() => expect(preview()?.textContent).toContain("Project: +other"), SLOW);
      expect(preview()!.textContent).not.toContain("Use +");
    });

    it("shows no Use line for a list that is not an active project (archived or unknown)", async () => {
      await show();
      const words = "Remodel kitchen #kitchen-remodel";
      stubPreview({ [words]: parsed({ title: "Remodel kitchen", list: "kitchen-remodel" }) });
      type(words);
      await waitFor(() => expect(preview()?.textContent).toContain("List: #kitchen-remodel"), SLOW);
      expect(preview()!.textContent).not.toContain("Use +");
    });
  });

  it("the edit hint names # as the list and + as the project", async () => {
    await show();
    card("tk_inbox").focus();
    fireEvent.keyDown(card("tk_inbox"), { key: "e" });
    const text = card("tk_inbox").textContent!;
    expect(text).toContain("#list and +project");
    expect(text).not.toContain("#project");
  });

  it("the created row shows its project as +slug in its details line", async () => {
    s.current = view({ today: { overdue: [row("tk_late", { due_date: "2026-11-10" })], due: [row("tk_pr", { title: "review PRs", projects: ["backend"] })] } });
    await show();
    expect(card("tk_pr").textContent).toContain("+backend");
  });
});

// The row's edit (design 02-tasks-edit): a day word the parser did not read is named under the row, as the preview names it.
describe("edit", () => {
  it("saving `Call mum friday` shows the unread words in the quick-add preview's text", async () => {
    await show();
    card("tk_inbox").focus();
    fireEvent.keyDown(card("tk_inbox"), { key: "e" });
    const input = screen.getByRole("textbox", { name: "Edit: tk_inbox" });
    fireEvent.change(input, { target: { value: "Call mum friday" } });
    s.answer = { status: 200, body: { task: { id: "tk_inbox", title: "Call mum friday" }, unread: ["friday"] } };
    s.current = view({ projects: [{ list: null, tasks: [row("tk_inbox", { title: "Call mum friday" })] }] });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(s.posts[0]!.url).toBe("/api/v1/tasks/edit");
    expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({ id: "tk_inbox", words: "Call mum friday" });
    await waitFor(() => expect(card("tk_inbox").textContent).toContain("Not understood, kept in the title: friday"), SLOW);
  });
});
