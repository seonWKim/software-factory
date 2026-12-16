// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// The row's ⋯ menu opens the edit form, as `e` does (design 02-tasks-page, the row actions decision).
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SLOW, card, chooseMenu, menuItems, reset, row, s, show, teardown, view } from "./ui-tasks-fixtures.js";

beforeEach(reset);
afterEach(teardown);

describe("Edit in the row menu", () => {
  it("an open row's menu lists Edit, with its shortcut, before Delete", async () => {
    await show();
    const items = menuItems(card("tk_inbox"));
    expect(items.indexOf("Edit")).toBeGreaterThanOrEqual(0);
    expect(items.indexOf("Edit")).toBeLessThan(items.indexOf("Delete"));
    const edit = [...card("tk_inbox").querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent === "Edit")!;
    expect(edit.getAttribute("aria-keyshortcuts")).toBe("e");
  });

  it("choosing Edit opens the form with the title selected and focused, and saving posts the new words", async () => {
    s.current = view({ projects: [{ list: null, tasks: [row("tk_inbox", { title: "Call mum" })] }] });
    await show();
    chooseMenu(card("tk_inbox"), "Edit");
    const input = (await screen.findByRole("textbox", { name: "Edit: Call mum" }, SLOW)) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input), SLOW);
    expect(input.value).toBe("Call mum");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, "Call mum".length]);
    fireEvent.change(input, { target: { value: "Call dad" } });
    s.answer = { status: 200, body: { task: { id: "tk_inbox", title: "Call dad" }, unread: [] } };
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(s.posts).toHaveLength(1), SLOW);
    expect(s.posts[0]!.url).toBe("/api/v1/tasks/edit");
    expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({ id: "tk_inbox", words: "Call dad" });
  });

  it("a done row's menu has no Edit", async () => {
    s.current = view({ projects: [{ list: null, tasks: [{ ...row("tk_done"), done_at: "2026-11-12T08:00:00.000Z" }, row("tk_inbox")] }] });
    await show();
    fireEvent.click(screen.getByText("1 done").closest("summary")!);
    await waitFor(() => expect(card("tk_done")).toBeTruthy(), SLOW);
    expect(menuItems(card("tk_done"))).not.toContain("Edit");
  });
});
