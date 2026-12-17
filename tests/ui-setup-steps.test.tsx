// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const MODULE = "../web/src/views/import-dialog.js";
const { ImportDialog, FirstRunImport } = (await import(/* @vite-ignore */ MODULE)) as {
  ImportDialog: FunctionComponent<{ start: "skills" | "mcp"; token: string; onDone: () => void; onClose: () => void }>;
  FirstRunImport: FunctionComponent;
};

// The import dialog's last step lists the non-secret setup steps (setup.state, setup.step), and FirstRunImport opens the
// dialog once when no setup step is done and no import is stored.

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const STEPS = [
  { name: "tokens", title: "Add keys", why: "Keys", secret: true, questions: [] },
  { name: "mode", title: "Choose a mode", why: "How agents ask", secret: false, questions: [] },
];
const IMPORT = (imported: boolean) => ({ items: [{ kind: "skill", source: "claude", name: "a", imported, refused: [] }], errors: [] });

function stub(done: string[], imported: boolean, posts: string[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/v1/session") return json({ as_of: "x", csrf_token: "t", commands_enabled: true, actor: null });
    if (url.startsWith("/api/v1/setup/step")) {
      posts.push(String(init?.body));
      return json({ ok: true, line: "✓", stop: false, lines: [], done: [...done, "mode"] });
    }
    if (url.startsWith("/api/v1/setup")) return json({ steps: STEPS, done });
    if (url === "/api/v1/plugins/import") return init?.method === "POST" ? json({ results: [{ outcome: "stored" }] }) : json(IMPORT(imported));
    return new Response("{}", { status: 404 });
  }));
}
const wrap = (el: ReturnType<typeof createElement>) => createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, el);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("import dialog setup steps", () => {
  it("lists only the non-secret steps after the import and runs one through setup.step", async () => {
    const posts: string[] = [];
    stub([], false, posts);
    render(wrap(createElement(ImportDialog, { start: "skills", token: "t", onDone: () => undefined, onClose: () => undefined })));
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Set up the rest" }));
    expect(await screen.findByText("Choose a mode")).toBeTruthy();
    expect(screen.queryByText("Add keys")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run Choose a mode" }));
    await waitFor(() => expect(posts.map((b) => JSON.parse(b).name)).toEqual(["mode"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Run Choose a mode" })).toBeNull());
  });
});

describe("FirstRunImport", () => {
  it("opens when no setup step is done and no import is stored", async () => {
    stub([], false);
    render(wrap(createElement(FirstRunImport)));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("stays closed once a step is done", async () => {
    stub(["mode"], false);
    render(wrap(createElement(FirstRunImport)));
    await waitFor(() => expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]).startsWith("/api/v1/setup"))).toBe(true));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays closed once an import is stored", async () => {
    stub([], true);
    render(wrap(createElement(FirstRunImport)));
    await waitFor(() => expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => c[0] === "/api/v1/plugins/import")).toBe(true));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the chat link /app/settings?import=setup", () => {
  it("opens the dialog on Settings › General at step 1, and closing it clears the parameter", async () => {
    stub([], false);
    history.replaceState(null, "", "/app/settings?import=setup");
    const GENERAL = "../web/src/views/settings/general.js";
    const { GeneralTab } = (await import(/* @vite-ignore */ GENERAL)) as {
      GeneralTab: FunctionComponent<{ view: unknown }>;
    };
    render(wrap(createElement(GeneralTab, { view: { csrf_token: "t", keys: [], notice_kinds: [] } })));
    expect(await screen.findByText("Import setup · 1 of 4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /close|cancel/i }));
    await waitFor(() => expect(screen.queryByText("Import setup · 1 of 4")).toBeNull());
    expect(location.search).not.toContain("import=");
  });
});
