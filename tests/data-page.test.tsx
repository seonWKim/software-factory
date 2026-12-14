// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json (no DOM, no JSX) would reject this file, and web/tsconfig.json lists only
// tests/ui-shell.test.tsx; both configs were outside this change's allowed paths. Once web/tsconfig.json
// includes this file and tsconfig.test.json excludes it, drop this line. It typechecks clean under the web config.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../web/src/App.js";
import { POLL_MS } from "../web/src/api.js";
import { CELL_MAX } from "../web/src/views/data.js";

// The Data page (design §9, issue #239): the table list, one page of rows, links, copy as JSON, long cells cut
// with "Show all", and no polling: it reads again only when Refresh is pressed.

const AT = "2026-11-07T00:00:00.000Z";
const LONG = "x".repeat(CELL_MAX + 100);
const overview = { as_of: AT, stages: {}, needs_you: 0, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 } };
const tables = {
  as_of: AT,
  tables: [
    {
      name: "run_attempts", rows: 1, columns: ["run_id", "attempt", "lease_token", "worker_id", "error_code"], hidden: ["lease_token"],
      description: "Each attempt of a run.", owner: "worker", column_docs: { error_code: "Why the attempt failed." },
    },
    { name: "work_items", rows: 2, columns: ["id", "title", "problem", "version"], hidden: [], description: "Work items.", owner: "controller", column_docs: {} },
  ],
  csrf_token: "tok-1",
};
const ASK_SQL = "SELECT count(*) AS failed_today FROM worker_runs WHERE kind = 'implement' AND status = 'failed'";
const workItems = {
  as_of: AT, table: "work_items", columns: ["id", "title", "problem", "version"], hidden: [], order_by: ["created_at", "id"], filter: null,
  total: 2, page: 1, limit: 50, run_items: {},
  rows: [
    { id: "wi_2", title: "[withheld: github_token]", problem: LONG, version: 3 },
    { id: "wi_1", title: "Plain", problem: "short", version: 1 },
  ],
};
const attempts = {
  as_of: AT, table: "run_attempts", columns: ["run_id", "attempt", "lease_token", "worker_id", "error_code"], hidden: ["lease_token"], order_by: ["started_at"],
  filter: null, total: 1, page: 1, limit: 50, run_items: { run_a: "wi_7" },
  rows: [{ run_id: "run_a", attempt: 1, lease_token: "[hidden]", worker_id: "host:1:0", error_code: null }],
};
const autonomy = { as_of: AT, merged: 3, with_push: 1, autonomy: 2 / 3 };
const RESPONSES: Record<string, unknown> = {
  "/api/v1/overview": overview,
  "/api/v1/data/autonomy": autonomy,
  "/api/v1/data/tables": tables,
  "/api/v1/data/tables/work_items": workItems,
  "/api/v1/data/tables/run_attempts": attempts,
};
let fetched: string[] = [];
let posted: { url: string; token: string | null; body: unknown }[] = [];
/** What POST /api/v1/data/ask answers: status and body. */
let askReply: { status: number; body: unknown } = { status: 200, body: {} };
let client: QueryClient;
let clip: string[] = [];

beforeEach(() => {
  fetched = [];
  posted = [];
  clip = [];
  history.replaceState(null, "", "/app/");
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push({ url, token: new Headers(init.headers).get("x-csrf-token"), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(askReply.body), { status: askReply.status, headers: { "content-type": "application/json" } });
    }
    fetched.push(url);
    const body = RESPONSES[url.split("?")[0]!];
    if (body === undefined) return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async (t: string) => void clip.push(t)) },
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

const dataReads = () => fetched.filter((u) => u.startsWith("/api/v1/data/"));

/** The table list, its "Browse tables" opened when it is still closed. */
async function browse() {
  const list = await screen.findByRole("navigation", { name: "Tables" });
  const toggle = (await within(list).findByText("Browse tables")).closest("summary")!;
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  return list;
}

async function openTable(name: string) {
  const list = await browse();
  fireEvent.click(await within(list).findByText(name));
  return screen.findByRole("table", { name });
}

describe("Data page", () => {
  it("Data is not in the sidebar (Settings > Advanced links it) and /app/data shows the closed table list beside the rows", async () => {
    mount();
    const side = screen.getByRole("complementary", { name: "Sidebar" });
    expect(within(side).queryByRole("link", { name: "Data" })).toBeNull();
    cleanup();
    history.replaceState(null, "", "/app/data");
    mount();
    expect(await screen.findByRole("heading", { name: "Data" })).toBeTruthy();
    expect(await screen.findByRole("navigation", { name: "Tables" })).toBeTruthy();
    expect(screen.getByText("Choose a table")).toBeTruthy();
  });

  it("with no table chosen, Show the tables opens the list and puts the focus on its first table", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const list = await screen.findByRole("navigation", { name: "Tables" });
    await within(list).findByText("Browse tables");
    const empty = screen.getByText("Choose a table").closest<HTMLElement>("[data-empty]")!;
    expect(empty.querySelector("svg")).not.toBeNull();
    expect(empty.textContent).toContain("Its rows show here, newest first.");
    expect(empty.textContent).toContain("or ask in chat: try 'which tasks did you finish this week?'");
    fireEvent.click(within(empty).getByRole("button", { name: "Show the tables" }));
    expect(document.activeElement).toBe(within(list).getAllByRole("button")[0]);
    expect(within(list).getAllByRole("button")[0]!.textContent).toContain("run_attempts");
    // Still open, and it closes as before.
    const toggle = within(list).getByText("Browse tables").closest("summary")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("an empty table offers another one, from its own place in the list; a filter that matches nothing says only that", async () => {
    RESPONSES["/api/v1/data/tables/work_items"] = { ...workItems, total: 0, rows: [] };
    try {
      history.replaceState(null, "", "/app/data");
      mount();
      const list = await browse();
      fireEvent.click(await within(list).findByText("work_items"));
      const empty = (await screen.findByText("This table is empty")).closest<HTMLElement>("[data-empty]")!;
      expect(empty.querySelector("svg")).not.toBeNull();
      expect(empty.textContent).toContain("or ask in chat: try 'what is the work_items table for?'");
      fireEvent.click(within(list).getByText("Browse tables"));
      fireEvent.click(within(empty).getByRole("button", { name: "Choose another table" }));
      expect(document.activeElement?.textContent).toContain("work_items");
      expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
      fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "zzz" } });
      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      const none = (await screen.findByText("No row matches this filter.")).closest<HTMLElement>("[data-empty]")!;
      expect(none.textContent).toBe("No row matches this filter.");
    } finally {
      RESPONSES["/api/v1/data/tables/work_items"] = workItems;
    }
  });

  it("the header says what the page holds, that it is read-only, and names Ask when its box is shown", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const header = (await screen.findByRole("heading", { name: "Data" })).closest("header")!;
    expect(await within(header).findByText("Everything the factory has stored, read-only. Ask a question below, or open a table to see its rows.")).toBeTruthy();
  });

  it("the first load shows no table name or line: Browse tables, below Ask, is closed until it is pressed", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const toggle = (await screen.findByText("Browse tables")).closest("summary")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("work_items")).toBeNull();
    expect(screen.queryByTestId("data-table-doc")).toBeNull();
    expect(screen.getByRole("region", { name: "Ask" }).compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText("work_items")).toBeTruthy();
    expect(screen.getAllByTestId("data-table-doc")).toHaveLength(2);
  });

  it("a table no component describes says so in the list and in its card", async () => {
    RESPONSES["/api/v1/data/tables"] = { ...tables, tables: [{ ...tables.tables[1], description: null, owner: null }] };
    try {
      history.replaceState(null, "", "/app/data");
      mount();
      await openTable("work_items");
      expect(screen.getByTestId("data-table-doc").textContent).toBe("Not described yet.");
      expect(screen.getByTestId("data-table-info").textContent).toBe("Not described yet.");
    } finally {
      RESPONSES["/api/v1/data/tables"] = tables;
    }
  });

  it("the table list shows row counts with their unit, and choosing a table loads its first page", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const list = await browse();
    expect(within(list).getByText("work_items").getAttribute("title")).toBe("work_items"); // a long name is cut on screen
    const counts = ["run_attempts", "work_items"].map((name) => within(list).getByText(name).nextElementSibling!);
    expect(counts.map((c) => [c.textContent, c.getAttribute("title")])).toEqual([["1 row", "1 row"], ["2 rows", "2 rows"]]);
    const t = await openTable("work_items");
    expect(dataReads()).toContain("/api/v1/data/tables/work_items");
    expect(within(t).getByText("Plain")).toBeTruthy();
    expect(screen.getByTestId("data-range").textContent).toBe("1–2 of 2");
    expect([...t.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Copy", "id", "title", "problem", "version"]);
  });

  it("sets no refetch interval: it reads again only when Refresh is pressed", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    await openTable("work_items");
    const data = client.getQueryCache().findAll().filter((q) => String(q.queryKey[0]).startsWith("/api/v1/data/"));
    expect(data.map((q) => q.queryKey[0])).toEqual(expect.arrayContaining(["/api/v1/data/autonomy", "/api/v1/data/tables", "/api/v1/data/tables/work_items"]));
    for (const q of data) expect((q.options as { refetchInterval?: unknown }).refetchInterval).toBeFalsy();
    const before = dataReads().length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(POLL_MS * 20)));
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(dataReads().length).toBe(before);
    // Refresh sits in the top bar's More menu (issue #79).
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(dataReads().length).toBe(before + data.length);
  });

  it("a wi_ value links to its item, a run_ value to the item that owns the run", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    let t = await openTable("work_items");
    expect(within(t).getByRole("link", { name: "wi_2" }).getAttribute("href")).toBe("/app/items/wi_2");
    t = await openTable("run_attempts");
    expect(within(t).getByRole("link", { name: "run_a" }).getAttribute("href")).toBe("/app/items/wi_7");
    expect(within(t).getByText("[hidden]")).toBeTruthy();
  });

  it("Copy row as JSON copies the values as shown, markers included, never a raw value", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    let t = await openTable("run_attempts");
    fireEvent.click(within(t).getByRole("button", { name: "Copy row as JSON" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(JSON.parse(clip[0]!)).toEqual({ run_id: "run_a", attempt: 1, lease_token: "[hidden]", worker_id: "host:1:0", error_code: null });
    t = await openTable("work_items");
    fireEvent.click(within(t).getAllByRole("button", { name: "Copy row as JSON" })[0]!);
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(JSON.parse(clip[1]!)).toMatchObject({ id: "wi_2", title: "[withheld: github_token]" });
  });

  it("a cell over 300 characters is cut, and Show all expands that one cell", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const t = await openTable("work_items");
    const cell = within(t).getByRole("button", { name: /^Show all/ }).closest("td")!;
    expect(cell.textContent).toContain(`${"x".repeat(CELL_MAX)}…`);
    expect(cell.textContent).not.toContain(LONG);
    expect(within(t).getAllByRole("button", { name: /^Show all/ })).toHaveLength(1);
    fireEvent.click(within(cell).getByRole("button", { name: /^Show all/ }));
    expect(cell.textContent).toBe(LONG);
    expect(within(t).queryByRole("button", { name: /^Show all/ })).toBeNull();
  });

  it("the filter sends col and val; paging is not shown past the last page", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    await openTable("work_items");
    fireEvent.click(screen.getByRole("combobox", { name: "Filter column" }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "Filter column" })).getByRole("option", { name: "problem" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter value" }), { target: { value: "it's" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(dataReads()).toContain("/api/v1/data/tables/work_items?col=problem&val=it%27s");
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says above the tables how many merges needed no help, as a count and a percentage, with what higher means", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const line = await screen.findByTestId("data-autonomy");
    expect([...line.children].map((e) => e.textContent)).toEqual([
      "Merged without your help: 2 of 3 (67%)",
      "Of the 3 changes the factory has merged, 2 needed no help from you. Higher means you step in less.",
    ]);
    expect(dataReads()).toContain("/api/v1/data/autonomy");
    const list = await browse();
    expect(line.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the raw ratio shows only in the value's tooltip, on hover and on keyboard focus", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const value = within(await screen.findByTestId("data-autonomy")).getByText("2 of 3 (67%)");
    expect(document.body.textContent).not.toContain("0.67");
    fireEvent.mouseEnter(value.parentElement!);
    expect(screen.getByRole("tooltip").textContent).toBe("Ratio 0.67");
    fireEvent.mouseLeave(value.parentElement!);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => value.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("Ratio 0.67");
  });

  it("with no merge yet the line says when the number shows", async () => {
    RESPONSES["/api/v1/data/autonomy"] = { as_of: AT, merged: 0, with_push: 0, autonomy: null };
    try {
      history.replaceState(null, "", "/app/data");
      mount();
      expect((await screen.findByTestId("data-autonomy")).textContent).toBe("Merged without your help: Not enough merges yet to say. It shows after 1 merge.");
    } finally {
      RESPONSES["/api/v1/data/autonomy"] = autonomy;
    }
  });

  it("the table list shows each table's owner and description, and its card the column meanings", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    const list = await browse();
    expect((await within(list).findAllByTestId("data-table-doc")).map((p) => p.textContent)).toEqual(["worker · Each attempt of a run.", "controller · Work items."]);
    await openTable("run_attempts");
    const info = screen.getByTestId("data-table-info");
    expect(info.textContent).toContain("Each attempt of a run.");
    expect(info.textContent).toContain("Owner: worker");
    const meanings = within(info).getByLabelText("Columns");
    expect(meanings.textContent).toBe("error_codeWhy the attempt failed.");
  });

  async function ask(question: string) {
    const box = await screen.findByRole("region", { name: "Ask" });
    fireEvent.change(within(box).getByRole("textbox", { name: /^Question/ }), { target: { value: question } });
    fireEvent.click(within(box).getByRole("button", { name: "Ask" }));
    return box;
  }

  it("Ask posts the question with the token, then shows the query, the one-line answer and the result table, in that order", async () => {
    askReply = { status: 200, body: { as_of: AT, sql: ASK_SQL, columns: ["failed_today"], rows: [[3]], truncated: false, answer: "failed_today: 3" } };
    history.replaceState(null, "", "/app/data");
    mount();
    const box = await ask("how many implement runs failed today");
    const result = await within(box).findByRole("table", { name: "Result" });
    expect(posted).toEqual([{ url: "/api/v1/data/ask", token: "tok-1", body: { question: "how many implement runs failed today" } }]);
    const sql = within(box).getByTestId("data-ask-sql");
    const line = within(box).getByTestId("data-ask-line");
    expect(sql.textContent).toBe(ASK_SQL);
    expect(line.textContent).toBe("failed_today: 3");
    expect(sql.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...result.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["3"]);
  });

  it("a refused query shows the query and the reason; a cut result says so; no model shows the message", async () => {
    history.replaceState(null, "", "/app/data");
    mount();
    askReply = { status: 422, body: { error: "Only one statement runs.", sql: "SELECT 1; SELECT 2", refused: "Only one statement runs." } };
    let box = await ask("two things");
    expect((await within(box).findByRole("alert")).textContent).toContain("Only one statement runs.");
    expect(within(box).getByTestId("data-ask-sql").textContent).toBe("SELECT 1; SELECT 2");
    expect(within(box).queryByRole("table")).toBeNull();
    askReply = { status: 200, body: { as_of: AT, sql: "SELECT x FROM n", columns: ["x"], rows: [[1], [2]], truncated: true, answer: null } };
    box = await ask("count");
    expect(await within(box).findByText("Showing the first 2 rows: the result was cut.")).toBeTruthy();
    expect(within(box).queryByTestId("data-ask-line")).toBeNull();
    askReply = { status: 503, body: { error: "No model is configured: Ask needs the Model plugin (plugins.llm)." } };
    box = await ask("anything");
    expect((await within(box).findByRole("alert")).textContent).toContain("No model is configured");
    expect(within(box).queryByTestId("data-ask-sql")).toBeNull();
  });

  it("with no Ask route the page shows no Ask box and its header does not name Ask", async () => {
    RESPONSES["/api/v1/data/tables"] = { ...tables, csrf_token: null };
    try {
      history.replaceState(null, "", "/app/data");
      mount();
      await screen.findByText("Browse tables");
      expect(screen.queryByRole("region", { name: "Ask" })).toBeNull();
      const header = screen.getByRole("heading", { name: "Data" }).closest("header")!;
      expect(within(header).getByText("Everything the factory has stored, read-only.")).toBeTruthy();
    } finally {
      RESPONSES["/api/v1/data/tables"] = tables;
    }
  });
});
