import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, expect, vi } from "vitest";

// The shared setup of the Chat page tests (tests/ui-chat*.test.tsx): a faked server that answers the generated
// client's routes (chat.send, chat.turns, chat.transcript and the items list), the render helpers and the hooks
// that reset both for each test. Importing this file registers the hooks in the importing test file.

// tsconfig.test.json checks the tests without JSX, so the components are built with createElement and their .tsx
// modules are loaded by specifiers the node check skips (as tests/ui-calendar-page.test.tsx does).
const APP_MODULE = "../web/src/App.js";
const PAGE_MODULE = "../web/src/views/chat-page.js";
const PAGES_MODULE = "../web/src/views/pages.js";
export const { App } = (await import(/* @vite-ignore */ APP_MODULE)) as { App: FunctionComponent };
export const { ChatPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { ChatPage: FunctionComponent };
export const { RunnersTab } = (await import(/* @vite-ignore */ PAGES_MODULE)) as { RunnersTab: FunctionComponent };

export const TOKEN = "tok_chat";
export const SLOW = { timeout: 5_000 };
export const AT = "2026-11-26T10:00:00.000Z";
export const ITEM = "wi_item_abc123";
export const REPLY = "This is a build task.\n\n```diff\n- old line\n+ new line\n```\n\n| Name | State |\n|---|---|\n| Alpha | Running |";

/** What the faked server saw and what it answers; reset before each test. */
export const fake: {
  sends: { token: string | null; body: { session_id?: string; text: string; images?: { name: string; data: string }[] } }[];
  turns: Record<string, unknown>[];
  recent: { chats: { session_id: string; preview: string | null; last_at: string }[]; total: number };
  sendStatus: number;
  sendBody: Record<string, unknown>;
  fetched: string[];
  mode: string;
  starters: { kind: "item" | "suggestion"; id: string; title: string; state: string }[];
  setup: { project?: string; model?: string };
} = { sends: [], turns: [], recent: { chats: [], total: 0 }, sendStatus: 200, sendBody: {}, fetched: [], mode: "ask_irreversible", starters: [], setup: {} };

export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const item = { id: ITEM, title: "Add a chat panel", state_label: "Running", stage: "implement" };

beforeEach(() => {
  fake.sends = [];
  fake.fetched = [];
  fake.mode = "ask_irreversible";
  fake.starters = [];
  fake.recent = { chats: [], total: 0 };
  fake.setup = {};
  fake.sendStatus = 200;
  fake.sendBody = { turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: REPLY };
  fake.turns = [
    { turn_id: "ct_run", session_id: "cs_run", status: "running", reason: null, created_at: AT, finished_at: null },
    { turn_id: "ct_ok", session_id: "cs_ok", status: "answered", reason: null, created_at: AT, finished_at: AT },
    { turn_id: "ct_held", session_id: "cs_held", status: "refused", reason: "withheld", created_at: AT, finished_at: AT },
  ];
  history.replaceState(null, "", "/app/");
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://127.0.0.1");
    fake.fetched.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname === "/api/v1/session") return json(200, { as_of: AT, csrf_token: TOKEN, commands_enabled: true, actor: "local:owner", actor_source: "environment" });
    if (u.pathname === "/api/v1/chat/send" && init?.method === "POST") {
      const { stream, ...body } = JSON.parse(String(init.body)) as { stream?: boolean };
      expect(stream).toBe(true);
      fake.sends.push({ token: new Headers(init.headers).get("x-csrf-token"), body: body as (typeof fake.sends)[number]["body"] });
      return json(fake.sendStatus, fake.sendBody);
    }
    if (u.pathname === "/api/v1/chat/mode") return json(200, { mode: fake.mode, ...fake.setup });
    if (u.pathname === "/api/v1/chat/starters") return json(200, { starters: fake.starters });
    if (u.pathname === "/api/v1/chats/recent") return json(200, fake.recent);
    if (u.pathname === "/api/v1/chat/turns") return json(200, { turns: fake.turns });
    if (u.pathname === "/api/v1/chat/transcript") {
      return json(200, { messages: [
        { seq: 0, role: "user", content: `About item: “Add a chat panel”, state Running, stage implement.\n\nWhat is this?` },
        { seq: 1, role: "assistant", content: "A build task." },
      ] });
    }
    if (u.pathname === "/api/v1/items") return json(200, { as_of: AT, total: 1, items: [item], facets: {}, counts: {} });
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

export const wrap = (child: ReturnType<typeof createElement>, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) =>
  createElement(QueryClientProvider, { client }, child);
/** The Chat page alone, at /app/chat (with `?item=` when `item` is given). */
export const page = (item?: string) => {
  history.replaceState(null, "", item === undefined ? "/app/chat" : `/app/chat?item=${encodeURIComponent(item)}`);
  return render(wrap(createElement(ChatPage)));
};
export const field = async () => (await screen.findByLabelText("Your message")) as HTMLTextAreaElement;
export const sendButton = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
/** Types `text` and presses Enter, once the session's token is in. */
export const ask = async (text: string) => {
  fireEvent.change(await field(), { target: { value: text } });
  await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
  fireEvent.keyDown(await field(), { key: "Enter" });
};
export const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
export const png = (name: string, size?: number) => new File([size === undefined ? new Uint8Array(PNG) : new Uint8Array(size)], name, { type: "image/png" });
export const b64 = btoa(String.fromCharCode(...PNG));
export const form = async () => (await field()).closest("form")!;
export const picker = async () => (await form()).querySelector<HTMLInputElement>("[data-file-picker]")!;
/** The conversation itself: the list of recent chats beside it names a chat by the same words. */
export const said = () => within(screen.getByRole("list", { name: "Conversation" }));
