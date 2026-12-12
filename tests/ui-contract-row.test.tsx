// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BANNER_MODULE = "../web/src/views/system-banner.js";
const { CheckRow } = (await import(/* @vite-ignore */ BANNER_MODULE)) as { CheckRow: FunctionComponent<{ action: unknown }> };

// The contract checkpoint's Needs-you row (design 09-dashboard-tasks): one plain sentence, the ids and tables under
// Details, Delete old tables behind a confirm dialog, and Keep them.

const TOKEN = "tok_contract";
const action = {
  code: "contract_pending",
  text: "Delete old database tables. Tables with rows are archived first.",
  command: "/approve or /reject, or factory migrate --contract",
  until: null,
  contract: { id: "20261109T0900-state-drop-legacy-tables", tables: [{ table: "legacy_alerts", rows: 0 }, { table: "legacy_claim_locks", rows: 1 }], window_end: "2026-12-25", window_days: 14, command: "/approve or /reject, or factory migrate --contract" },
};
let posts: { url: string; body: unknown; token: string | null }[] = [];

beforeEach(() => {
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body ?? "{}")), token: new Headers(init.headers).get("x-csrf-token") });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.split("?")[0] === "/api/v1/pauses") return new Response(JSON.stringify({ pauses: [], csrf_token: TOKEN }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, createElement(CheckRow, { action })));
}

describe("contract checkpoint row", () => {
  it("shows plain words outside Details, and the id, tables, date and command inside it", async () => {
    const { container } = mount();
    await screen.findByRole("button", { name: "Delete old tables" });
    const details = container.querySelector("[data-contract-details]")!;
    const visible = (container.textContent ?? "").replace(details.textContent ?? "", "");
    expect(visible).toContain("Delete old database tables.");
    for (const re of [/\d{8}T\d{4}-/, /\b[a-z]+_[a-z_]+\b/, /\d{4}-\d{2}-\d{2}/, /\/approve|\/reject|factory migrate/]) expect(visible).not.toMatch(re);
    expect(details.textContent).toContain("20261109T0900-state-drop-legacy-tables");
    expect(details.textContent).toContain("legacy_claim_locks: 1 rows");
    expect(details.textContent).toContain("2026-12-25");
    expect(details.textContent).toContain("factory migrate --contract");
  });

  it("Delete old tables asks first, then posts confirm: true with the token", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Delete old tables" }));
    expect(posts).toHaveLength(0);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete old tables" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/api/v1/migrate/contract", body: { confirm: true }, token: TOKEN });
  });

  it("Keep them posts the reject at once", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Keep them" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toBe("/api/v1/migrate/contract/reject");
    expect(posts[0]!.token).toBe(TOKEN);
  });
});
