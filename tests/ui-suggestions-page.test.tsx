// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../web/src/i18n/en.js";
import { CATALOGS } from "../web/src/i18n/index.js";
import { PAGES, pagesIn, routeFor } from "../web/src/pages.js";

// The page is built with createElement and its .tsx module loaded by a specifier the node check skips (as proposals-page.test.tsx).
const PAGE_MODULE = "../web/src/views/suggestions.js";
const { SuggestionsPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { SuggestionsPage: FunctionComponent };

// The Suggestions page (design 09-dashboard-suggestions): New then Answered cards, Accept and Dismiss on each new row,
// Dismiss in a Dialog with an optional reason; both send suggestions.answer with the CSRF token.

const TOKEN = "tok_suggestions";
const SLOW = { timeout: 5_000 };
type Row = { id: string; kind: "automate" | "feedback" | "link"; title: string; body: string; evidence: string; proposed_action: string; created_at: string; state: "new" | "accepted" | "dismissed"; answer_reason: string | null; answered_at: string | null; answered_by: string | null };
const row = (over: Partial<Row> = {}): Row => ({
  id: "sug_1", kind: "automate", title: "Automate the weekly report", body: "You open the same three pages every Monday.", evidence: "Seen 4 Mondays in a row.",
  proposed_action: "make a task", created_at: "2026-12-01T00:00:00.000Z", state: "new", answer_reason: null, answered_at: null, answered_by: null, ...over,
});

let current: Row[];
let posts: { url: string; token: string; body: Record<string, unknown> }[];
let refuse: string | null;

beforeEach(() => {
  current = [row(), row({ id: "sug_2", kind: "link", title: "Link your notes", state: "accepted", answered_at: "2026-12-02T00:00:00.000Z", answered_by: "owner" })];
  posts = [];
  refuse = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ url, token: (init.headers as Record<string, string>)["x-csrf-token"]!, body });
      if (refuse) return json({ error: refuse }, 503);
      const id = /suggestions\/([^/]+)\/answer/.exec(url)![1]!;
      const state = body.answer === "accept" ? "accepted" : "dismissed";
      current = current.map((s) => (s.id === id ? { ...s, state, answer_reason: (body.reason as string) ?? null } : s));
      return json({ answered: true, suggestion: current.find((s) => s.id === id) });
    }
    if (url === "/api/v1/suggestions") return json({ suggestions: current });
    if (url === "/api/v1/session") return json({ as_of: "x", csrf_token: TOKEN, commands_enabled: true, actor: "owner", actor_source: "config" });
    return json({ error: "Not found." }, 404);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(SuggestionsPage)));
}
const item = (id: string) => document.querySelector<HTMLElement>(`[data-suggestion="${id}"]`)!;
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[data-dialog]")!;
const SIDE_EFFECT_FREE = (): number => posts.length;

describe("Suggestions page", () => {
  it("is a page at /app/suggestions, in the sidebar's Tasks group", () => {
    expect(routeFor("/app/suggestions").page.label).toBe("Suggestions");
    expect(pagesIn("tasks").map((p) => p.path)).toContain("suggestions");
    expect(PAGES.map((p) => p.path)).toContain("suggestions");
  });

  it("is a PageHeader, then a New card, then an Answered card, with the new ones first", async () => {
    show();
    const list = await screen.findByRole("list", { name: "New" }, SLOW);
    expect(screen.getByRole("heading", { level: 1, name: "Suggestions" })).toBeTruthy();
    expect(within(list).getAllByRole("listitem").map((li) => li.dataset.suggestion)).toEqual(["sug_1"]);
    expect(within(screen.getByRole("list", { name: "Answered" })).getAllByRole("listitem").map((li) => li.dataset.suggestion)).toEqual(["sug_2"]);
    expect([...document.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["New", "Answered"]);
  });

  it("shows each kind as a neutral Badge in owner words with a title legend", async () => {
    current = [row({ id: "sug_a" }), row({ id: "sug_f", kind: "feedback", title: "F" }), row({ id: "sug_l", kind: "link", title: "L" })];
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    const want = { sug_a: "Accept records an automation", sug_f: "Accept records a feedback request", sug_l: "Accept records a link" };
    for (const [id, text] of Object.entries(want)) {
      const badge = item(id).querySelector("[data-level]")!;
      expect(badge.textContent).toBe(text);
      expect(badge.getAttribute("data-level")).toBe("neutral");
      expect(badge.parentElement!.getAttribute("title")).toMatch(/Accepting records your yes/);
    }
  });

  it("shows the kind as a Badge, the title, the body in Clamp and the evidence in a Disclosure", async () => {
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    const r = item("sug_1");
    expect(r.querySelector("[data-level]")!.textContent).toBe("Accept records an automation");
    expect(r.textContent).toContain("Automate the weekly report");
    expect(r.querySelector("p.line-clamp-2")!.textContent).toBe("You open the same three pages every Monday.");
    const details = r.querySelector("details")!;
    expect(details.textContent).toContain("Why the factory suggests this");
    expect(details.textContent).toContain("Seen 4 Mondays in a row.");
  });

  it("shows Accept (primary) and Dismiss (secondary) on every new row, and neither on an answered one", async () => {
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    const accept = within(item("sug_1")).getByRole("button", { name: /^Accept/ });
    const dismiss = within(item("sug_1")).getByRole("button", { name: /^Dismiss/ });
    expect(accept.className).toContain("bg-accent");
    expect(dismiss.className).not.toContain("bg-accent");
    expect(within(item("sug_2")).queryByRole("button", { name: /^(Accept|Dismiss)/ })).toBeNull();
    expect(within(item("sug_2")).getByText("Accepted")).toBeTruthy();
  });

  it("Accept sends suggestions.answer with the token, and the row moves to Answered without a reload", async () => {
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(posts).toHaveLength(1), SLOW);
    expect(posts[0]).toEqual({ url: "/api/v1/suggestions/sug_1/answer", token: TOKEN, body: { answer: "accept" } });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Answered" })).getAllByRole("listitem").map((li) => li.dataset.suggestion)).toEqual(["sug_1", "sug_2"]), SLOW);
    expect(screen.queryByRole("list", { name: "New" })).toBeNull();
  });

  it("Dismiss opens a Dialog with an optional reason in a Textarea in a Field, leaves the row's height, and confirming sends the reason", async () => {
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    const before = item("sug_1").innerHTML;
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Dismiss/ }));
    expect(SIDE_EFFECT_FREE()).toBe(0);
    const d = dialog();
    const area = within(d).getByLabelText("Reason (optional)") as HTMLTextAreaElement;
    expect(area.tagName).toBe("TEXTAREA");
    expect(area.closest("[data-field-hint]") ?? area.parentElement!.querySelector("[data-field-hint]")).toBeTruthy();
    // The dialog is portalled out of the row, so the row is as it was.
    expect(item("sug_1").innerHTML).toBe(before);
    expect(item("sug_1").contains(d)).toBe(false);
    fireEvent.change(area, { target: { value: "Not for me" } });
    fireEvent.click(within(d).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(posts).toHaveLength(1), SLOW);
    expect(posts[0]).toEqual({ url: "/api/v1/suggestions/sug_1/answer", token: TOKEN, body: { answer: "dismiss", reason: "Not for me" } });
    await waitFor(() => expect(document.querySelector("dialog[data-dialog]")).toBeNull(), SLOW);
    expect(await screen.findByText("Your reason: Not for me", {}, SLOW)).toBeTruthy();
  });

  it("sends a dismiss with no reason key when the reason is left empty", async () => {
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Dismiss/ }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(posts).toHaveLength(1), SLOW);
    expect(posts[0]!.body).toEqual({ answer: "dismiss" });
  });

  it("shows a refused Accept on its own line under the row, and a refused Dismiss in the Dialog, which stays open", async () => {
    refuse = "No acting user.";
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Accept/ }));
    const alert = await within(item("sug_1")).findByRole("alert", {}, SLOW);
    expect(alert.textContent).toBe("Could not send your answer: No acting user.");
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Dismiss/ }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dialog().textContent).toContain("Could not send your answer: No acting user."), SLOW);
  });

  it("says under each new row what Accept does for its kind, and that Dismiss keeps the title out for 30 days", async () => {
    current = [
      row({ id: "sug_a", kind: "automate", title: "A" }),
      row({ id: "sug_f", kind: "feedback", title: "F" }),
      row({ id: "sug_l", kind: "link", title: "L" }),
      row({ id: "sug_x", kind: "link", title: "X", state: "accepted" }),
    ];
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    const line = (id: string) => [...item(id).querySelectorAll("p")].map((p) => p.textContent);
    expect(line("sug_a")).toContain("If you accept: the factory marks this accepted. It does not create the task yet.");
    expect(line("sug_f")).toContain("If you accept: the factory marks this accepted. It does not record the feedback yet.");
    expect(line("sug_l")).toContain("If you accept: the factory marks this accepted. It does not link the items yet.");
    expect(line("sug_x").some((x) => x?.startsWith("If you accept"))).toBe(false);
    fireEvent.click(within(item("sug_a")).getByRole("button", { name: /^Dismiss/ }));
    expect(dialog().textContent).toContain("Closes this suggestion as dismissed. You cannot undo this. The factory does not suggest the same title again for 30 days.");
  });

  it("with none at all, says how to turn on an activity source and links to Settings → My day", async () => {
    current = [];
    show();
    expect(await screen.findByText("No suggestions yet", {}, SLOW)).toBeTruthy();
    const link = screen.getByRole("link", { name: "Settings → My day" });
    expect(link.getAttribute("href")).toBe("/app/settings#my-day");
    expect(document.querySelector("[data-empty]")!.textContent).toContain("turn on an activity source");
  });

  it("puts its text in the catalogs and shows no snake_case word, ID or API name outside [data-raw]", async () => {
    const keys = Object.keys(en).filter((k) => k.startsWith("suggestions."));
    expect(keys.length).toBeGreaterThan(0);
    // The three kind badges and their legends are English only until someone translates them (the catalog is partial).
    const untranslated = /^suggestions\.kind(Legend)?\.(automate|feedback|link)$/;
    for (const key of keys.filter((k) => !untranslated.test(k))) expect(CATALOGS.ko, key).toHaveProperty([key]);
    for (const key of keys.filter((k) => /^suggestions\.kind\.(automate|feedback|link)$/.test(k))) expect(CATALOGS.ko, key).not.toHaveProperty([key]);
    show();
    await screen.findByRole("list", { name: "New" }, SLOW);
    fireEvent.click(within(item("sug_1")).getByRole("button", { name: /^Dismiss/ }));
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("[data-raw]").forEach((n) => n.remove());
    const text = clone.textContent ?? "";
    expect(text).not.toMatch(/[a-z]+_[a-z]+/);
    expect(text).not.toMatch(/sug_\d|suggestions\.|\/api\//);
  });
});
