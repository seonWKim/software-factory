// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { readFileSync } from "node:fs";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../web/src/i18n/en.js";
import { CATALOGS } from "../web/src/i18n/index.js";
import { SLOW, TOKEN, ask, fake, json, page } from "./ui-chat-fake.js";

// The suggestions a chat turn read (design 09-dashboard-chat, 04-chat-agent): chat.send's suggestions drawn under the
// reply as a Card of the Suggestions page's own rows; Accept and Dismiss send suggestions.answer with the CSRF token
// and run no chat turn; each row takes its state from the shared suggestions list once loaded.

type Row = { id: string; kind: "automate" | "feedback" | "link"; title: string; body: string; evidence: string; proposed_action: string; created_at: string; state: "new" | "accepted" | "dismissed"; answer_reason: string | null; answered_at: string | null; answered_by: string | null };
const row = (over: Partial<Row> = {}): Row => ({
  id: "sug_1", kind: "automate", title: "Automate the weekly report", body: "You open the same three pages every Monday.", evidence: "Seen 4 Mondays in a row.",
  proposed_action: "make a task", created_at: "2026-12-01T00:00:00.000Z", state: "new", answer_reason: null, answered_at: null, answered_by: null, ...over,
});

let current: Row[];
let answers: { url: string; token: string | null; body: Record<string, unknown> }[];
let listed: number;

beforeEach(() => {
  current = [row(), row({ id: "sug_2", kind: "link", title: "Link your notes" })];
  answers = [];
  listed = 0;
  fake.sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "You have two suggestions.", suggestions: current };
  const base = fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/suggestions") {
      listed++;
      return json(200, { suggestions: current });
    }
    const answer = /^\/api\/v1\/suggestions\/([^/]+)\/answer$/.exec(u.pathname);
    if (answer && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      answers.push({ url: u.pathname, token: new Headers(init.headers).get("x-csrf-token"), body });
      const state = body.answer === "accept" ? "accepted" : "dismissed";
      current = current.map((s) => (s.id === answer[1] ? { ...s, state, answer_reason: (body.reason as string | undefined) ?? null, answered_at: "2026-12-04T00:00:00.000Z", answered_by: "owner" } : s));
      return json(200, { answered: true, suggestion: current.find((s) => s.id === answer[1]) });
    }
    return base(url, init);
  }));
});

const reply = () => screen.findByText("You have two suggestions.", {}, SLOW);
const card = () => document.querySelector<HTMLElement>("[data-chat-suggestions]")!;
const rowOf = (id: string) => card().querySelector<HTMLElement>(`[data-suggestion="${id}"]`)!;
const dialog = () => document.querySelector<HTMLDialogElement>("dialog[data-dialog]")!;

describe("the chat's suggestions card", () => {
  it("draws the rows a turn read as a Card under its reply, one SuggestionItem per row, from suggestions-row.tsx", async () => {
    page();
    await ask("What do you suggest?");
    const text = await reply();
    const li = text.closest("li[data-from='chat']")!;
    expect(li.contains(card())).toBe(true);
    // Under the reply: the card follows the reply's text in the document.
    expect(text.compareDocumentPosition(card()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const region = within(li as HTMLElement).getByRole("region", { name: en["suggestions.chatCard"] });
    expect(within(region).getByRole("heading", { level: 2, name: new RegExp(en["suggestions.chatCard"]) })).toBeTruthy();
    expect(within(within(region).getByRole("list", { name: en["suggestions.chatCard"] })).getAllByRole("listitem").map((x) => x.dataset.suggestion)).toEqual(["sug_1", "sug_2"]);
    expect(within(rowOf("sug_1")).getByText("Automate the weekly report")).toBeTruthy();
    const source = readFileSync("web/src/views/chat-suggestions-card.tsx", "utf8");
    expect(source).toMatch(/import \{[^}]*\bSuggestionItem\b[^}]*\} from "\.\/suggestions-row\.js"/);
    expect(readFileSync("web/src/views/suggestions.tsx", "utf8")).toMatch(/import \{[^}]*\bSuggestionItem\b[^}]*\} from "\.\/suggestions-row\.js"/);
  });

  it("shows no card for a reply whose turn read no suggestions", async () => {
    fake.sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "You have two suggestions." };
    page();
    await ask("Hello");
    await reply();
    expect(card()).toBeNull();
  });

  it("each row shows Accept and Dismiss side by side; Accept sends suggestions.answer at once with the CSRF token and runs no chat turn", async () => {
    page();
    await ask("What do you suggest?");
    await reply();
    const buttons = within(rowOf("sug_1")).getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Dismiss", "Accept"]);
    const sends = fake.sends.length;
    fireEvent.click(within(rowOf("sug_1")).getByRole("button", { name: "Accept: Automate the weekly report" }));
    await waitFor(() => expect(answers).toHaveLength(1), SLOW);
    expect(answers[0]).toEqual({ url: "/api/v1/suggestions/sug_1/answer", token: TOKEN, body: { answer: "accept" } });
    expect(fake.sends).toHaveLength(sends);
  });

  it("Dismiss opens the page's Dialog with the optional reason; an empty reason is not sent", async () => {
    page();
    await ask("What do you suggest?");
    await reply();
    fireEvent.click(within(rowOf("sug_1")).getByRole("button", { name: "Dismiss: Automate the weekly report" }));
    expect(dialog()).toBeTruthy();
    expect(within(dialog()).getByLabelText("Reason (optional)")).toBeTruthy();
    expect(answers).toHaveLength(0);
    fireEvent.change(within(dialog()).getByLabelText("Reason (optional)"), { target: { value: "   " } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(answers).toHaveLength(1), SLOW);
    expect(answers[0]!.body).toEqual({ answer: "dismiss" });
    expect(answers[0]!.token).toBe(TOKEN);
    expect(fake.sends).toHaveLength(1);
  });

  it("a row takes its state from the shared suggestions list, so an answer moves it to Answered without a reload", async () => {
    page();
    await ask("What do you suggest?");
    await reply();
    await waitFor(() => expect(listed).toBeGreaterThan(0), SLOW);
    fireEvent.click(within(rowOf("sug_2")).getByRole("button", { name: "Accept: Link your notes" }));
    await waitFor(() => expect(within(rowOf("sug_2")).queryByRole("button", { name: "Accept: Link your notes" })).toBeNull(), SLOW);
    expect(within(rowOf("sug_2")).getByText("Accepted")).toBeTruthy();
    // The other row is still new, and the reply's own rows did not change: the state came from the list.
    expect(within(rowOf("sug_1")).getByRole("button", { name: "Accept: Automate the weekly report" })).toBeTruthy();
    expect((fake.sendBody.suggestions as Row[]).find((s) => s.id === "sug_2")!.state).toBe("new");
    expect(listed).toBeGreaterThan(1);
  });

  it("an answer made elsewhere shows once the shared list is loaded", async () => {
    current = current.map((s) => (s.id === "sug_1" ? { ...s, state: "dismissed", answer_reason: "not now" } : s));
    fake.sendBody = { ...fake.sendBody, suggestions: [row(), row({ id: "sug_2", kind: "link", title: "Link your notes" })] };
    page();
    await ask("What do you suggest?");
    await reply();
    await waitFor(() => expect(within(rowOf("sug_1")).getByText("Dismissed")).toBeTruthy(), SLOW);
    expect(within(rowOf("sug_1")).queryByRole("button", { name: /Accept/ })).toBeNull();
  });

  it("the card's title is in English and Korean", () => {
    expect(en["suggestions.chatCard"]).toBe("Suggestions");
    expect((CATALOGS.ko as Record<string, string>)["suggestions.chatCard"]).toBeTruthy();
  });
});
