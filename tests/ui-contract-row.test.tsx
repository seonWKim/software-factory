// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BANNER_MODULE = "../web/src/views/system-banner.js";
const { CheckRow } = (await import(/* @vite-ignore */ BANNER_MODULE)) as { CheckRow: FunctionComponent<{ action: unknown }> };

// The contract checkpoint's Needs-you row (design 09-dashboard-tasks): one plain sentence for every pending migration,
// their ids and tables under Details, Delete old tables behind a confirm dialog, and Keep them.

const TOKEN = "tok_contract";
const LEGACY = { id: "20261109T0900-state-drop-legacy-tables", tables: [{ table: "legacy_alerts", rows: 0 }, { table: "legacy_claim_locks", rows: 1 }], window_end: "2026-12-25", window_days: 14 };
const PREFIX = { id: "20261108T1300-state-prefix-tables", tables: [{ table: "old_runs", rows: 7 }], window_end: "2026-12-22", window_days: 14 };
const action = {
  code: "contract_pending",
  text: "Delete old database tables from 2 migrations. Tables with rows are archived first.",
  command: "/approve or /reject, or factory migrate --contract",
  until: null,
  contracts: [LEGACY, PREFIX],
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

function mount(contracts = action.contracts) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, createElement(CheckRow, { action: { ...action, contracts } })));
}

describe("contract checkpoint row", () => {
  it("shows plain words outside Details, and each id, its tables and date, and the command once, inside it", async () => {
    const { container } = mount();
    await screen.findByRole("button", { name: "Delete old tables" });
    const details = container.querySelector("[data-contract-details]")!;
    const visible = (container.textContent ?? "").replace(details.textContent ?? "", "");
    expect(visible).toContain("Delete old database tables from 2 migrations.");
    for (const re of [/\d{8}T\d{4}-/, /\b[a-z]+_[a-z_]+\b/, /\d{4}-\d{2}-\d{2}/, /\/approve|\/reject|factory migrate/]) expect(visible).not.toMatch(re);
    for (const text of [LEGACY.id, "legacy_claim_locks: 1 rows", "2026-12-25", PREFIX.id, "old_runs: 7 rows", "2026-12-22"]) expect(details.textContent).toContain(text);
    expect(details.textContent!.split("factory migrate --contract")).toHaveLength(2);
  });

  it("puts its two small buttons together in the row's action place", async () => {
    const { container } = mount();
    await screen.findByRole("button", { name: "Delete old tables" });
    const buttons = within(container.querySelector<HTMLElement>("[data-row-action]")!).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Delete old tables", "Keep them"]);
    for (const b of buttons) expect(b.className).toContain("min-w-22");
    expect(buttons[0]!.parentElement).toBe(buttons[1]!.parentElement);
    expect(buttons[0]!.parentElement!.className).toContain("gap-2");
  });

  it.each([
    ["3 old tables from 2 migrations", [LEGACY, PREFIX]],
    ["2 old tables from 1 migration", [LEGACY]],
    ["1 old table from 1 migration", [PREFIX]],
  ])("the confirm dialog says it drops %s", async (count, contracts) => {
    mount(contracts);
    fireEvent.click(await screen.findByRole("button", { name: "Delete old tables" }));
    expect((await screen.findByRole("dialog")).textContent).toContain(`It drops ${count}. Any that still hold rows are copied to a backup first. This cannot be undone from the dashboard.`);
  });

  it("a refused Keep them says why on the row's second line", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ error: "The database is busy." }), { status: 500, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify(url.split("?")[0] === "/api/v1/pauses" ? { pauses: [], csrf_token: TOKEN } : {}), { status: 200, headers: { "content-type": "application/json" } })));
    const { container } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Keep them" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The database is busy.");
    expect(container.querySelector("[data-row-second]")!.textContent).toBe("The database is busy.");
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
    expect(posts[0]).toEqual({ url: "/api/v1/migrate/contract/reject", body: {}, token: TOKEN });
  });
});
