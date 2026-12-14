// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../web/src/App.js";
import { ID_CLASS, LINK_CLASS } from "../web/src/components/ui/link-style.js";
import { ItemsTable } from "../web/src/views/common.js";

// The shared link style (issue #270): every link in the views renders LINK_CLASS, except the sidebar.

const AT = "2026-11-07T00:00:00.000Z";
const row = (n: number, extra: object = {}) => ({
  id: `wi_${n}`, source: { type: "github_issue", id: `o/r#${n}`, link: `https://github.com/o/r/issues/${n}` }, title: `Title ${n}`, item_phase: "needs_approval", reason_code: "person",
   stage: "READY", tier: 2, kind: null, blocked_on: "human", blocked_reason: null, close_reason: null, run_status: null,
  change_ref: null, change_url: null, since: AT, updated_at: AT, version: 1, dependents: 0, conflicts: { automatic: 0, person: 0 },
  issue: { number: n, url: `https://github.com/o/r/issues/${n}` }, ...extra,
});
const withPr = row(1, { change_ref: "9", change_url: "https://github.com/o/r/pull/9" });
const overview = {
  as_of: AT, stages: {}, needs_you: 1, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 },
  plugins: { issues: "github" },
};
const RESPONSES: Record<string, unknown> = {
  "/api/v1/overview": overview,
  "/api/v1/items": { as_of: AT, total: 1, items: [withPr], facets: { allStates: 1, state: { needs: 1, needs_approval: 1 } }, counts: { open: 0, running: 1 } },
  "/api/v1/items/wi_1": {
    as_of: AT, item: { ...withPr, loop_count: 0, restart_count: 0, token_cost: 0, created_at: AT }, timeline: [], runs: [],
  },
  "/api/v1/tasks": { today_date: "2026-11-07", today: { overdue: [], due: [{ id: "tk_1", title: "Task 1", list: null, priority: null, due_date: null, due_time: null, recurrence: null, work_item_id: "wi_1" }] }, upcoming: [], projects: [], csrf_token: "tok", can_build: true, active_projects: [] },
  "/api/v1/runs": { as_of: AT, runs: [] },
  "/api/v1/queue": { as_of: AT, queue: [] },
  "/api/v1/data/tables": { as_of: AT, tables: [{ name: "work_items", rows: 1, columns: ["id"], hidden: [] }] },
  "/api/v1/data/tables/work_items": {
    as_of: AT, table: "work_items", columns: ["id"], hidden: [], order_by: ["id"], filter: null, total: 1, page: 1, limit: 50, run_items: {},
    rows: [{ id: "wi_1" }],
  },
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = RESPONSES[url.split("?")[0]!];
    if (body === undefined) return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountAt(path: string, ready: string) {
  history.replaceState(null, "", `/app/${path}`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const out = render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
  await screen.findAllByText(ready);
  return out;
}
/** The links outside the sidebar navigation. */
function contentLinks(root: HTMLElement): HTMLAnchorElement[] {
  // A Needs-you row's title and PR links are quiet (text-1 and muted, design 09-dashboard-app), not the accent link.
  return [...root.querySelectorAll<HTMLAnchorElement>("a")].filter((a) => !a.closest("nav") && !(a.closest("[data-key]") && /\btext-text-[12]\b/.test(a.className)));
}
function expectShared(links: HTMLAnchorElement[]) {
  expect(links.length).toBeGreaterThan(0);
  for (const a of links) {
    const own = a.className.includes("font-mono") ? ID_CLASS : LINK_CLASS;
    expect(a.className.split(/\s+/), a.outerHTML).toEqual(expect.arrayContaining(own.split(" ")));
  }
}

describe("shared link style", () => {
  // The Tasks page has no accent content link left: an open task's title opens its description dialog, a built task
  // shows no raw item ID, and the Needs you titles are quiet (filtered out above) (owner feedback 2026-11-20).
  it("is applied to every link on Work items, an item page and Data", async () => {
    for (const [path, ready] of [["items", "Title 1"], ["items/wi_1", "Title 1"], ["data", "Browse tables"]] as const) {
      const { container } = await mountAt(path, ready);
      if (path === "data") { fireEvent.click(screen.getByText("Browse tables")); fireEvent.click((await screen.findAllByText("work_items"))[0]!); await screen.findAllByText("wi_1"); }
      // Work's own content is the item rows (no Activity section below): a seeded row's title link is the one checked.
      if (path === "items") expectShared(screen.getAllByText("Title 1").map((e) => e.closest("a")).filter((l): l is HTMLAnchorElement => l !== null));
      else expectShared(contentLinks(container));
      cleanup();
    }
  });

  it("keeps font-medium on titles and tabular-nums on the source link", async () => {
    const { container } = await mountAt("items", "Title 1");
    const title = screen.getAllByText("Title 1").map((e) => e.closest("a")).find(Boolean)!;
    expect(title.className).toContain("font-medium");
    cleanup();
    const page = await mountAt("items/wi_1", "Title 1");
    const source = contentLinks(page.container).find((a) => a.getAttribute("href") === "https://github.com/o/r/issues/1")!;
    expect(source.className).toContain("tabular-nums");
    expect(source.className.split(/\s+/)).toEqual(expect.arrayContaining(ID_CLASS.split(" ")));
  });

  it("leaves the sidebar links on their own classes", async () => {
    const { container } = await mountAt("items", "Title 1");
    const side = container.querySelector("nav")!;
    for (const a of side.querySelectorAll("a")) expect(a.className).not.toContain(LINK_CLASS);
  });

  it("renders a change_ref with no change_url as plain text, in the row's action", () => {
    const rows = [row(2, { issue: null, change_ref: "5", change_url: null })];
    const { container } = render(<ItemsTable items={rows} now={Date.parse(AT)} label="Needs you" empty="none" plugins={{ issues: "github" }} />);
    const action = container.querySelector("[data-row-action]")!;
    expect(action.textContent).toBe("PR #5");
    expect(action.querySelector("a")).toBeNull();
    expect(action.innerHTML).not.toContain("accent");
  });

});

describe("accent is a text colour only on the selected fill", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
  it("text-accent is only in the current row (parts.tsx) and the pressed Button (button.tsx, aria-pressed)", () => {
    const plain = walk("web/src").filter((f) => /(?<!aria-pressed:)text-accent/.test(readFileSync(f, "utf8")));
    expect(plain).toEqual([join("web/src", "components", "ui", "parts.tsx")]);
    const pressed = walk("web/src").filter((f) => /aria-pressed:text-accent/.test(readFileSync(f, "utf8")));
    expect(pressed).toEqual([join("web/src", "components", "ui", "button.tsx")]);
  });
  it("has link and ID styles in link-style.ts as token classes", () => {
    expect(LINK_CLASS.split(" ")).toEqual(expect.arrayContaining(["text-text-1", "underline"]));
    expect(LINK_CLASS).not.toContain("hover:underline");
    expect(ID_CLASS.split(" ")).toEqual(expect.arrayContaining(["text-text-3", "font-mono"]));
    expect(`${LINK_CLASS} ${ID_CLASS}`).not.toContain("accent");
  });
});
