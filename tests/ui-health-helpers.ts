// Health page jsdom helpers (tests/ui-health-*.test.tsx): fixtures, the fetch stub, show() and visibleText.
// Only modules with no store behind them are imported for the page: under jsdom on Node 22, node:sqlite cannot load.
// So these helpers do not live in tests/helpers/classifier.ts: it imports the store and src/ui/*, and src/ui/rules-api.ts
// fails at import under jsdom ("The URL must be of scheme file"), which empties every Health suite.
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, vi } from "vitest";
import type { GitHubBudget, Overview } from "../web/src/api.js";

export const RESET = "2099-01-01T09:12:00.000Z";
export const SLOW = { timeout: 5_000 };
export const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const budget = (over: Partial<GitHubBudget> = {}): GitHubBudget => ({
  limit: 5000, remaining: 812, reset_at: RESET, budget_share: 1, share_limit: null, counted: 37, state: "ok", as_of: RESET, replica_id: "host:42",
  wait_reason: null, ...over,
});
export const overview = (over: Partial<Overview> = {}): Overview => ({
  as_of: RESET, stages: {}, needs_you: 0, open: 0, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 }, ...over,
});

/** What the stubbed API answers; `useHealthFetch` resets it before each test. */
export const health: { current: Overview; overviewReads: number; healthBody: unknown; runs: number; runBody: unknown } = {
  current: overview(), overviewReads: 0, healthBody: null, runs: 0, runBody: null,
};

/** The viewer's local clock time, as the page writes it ("9:51 PM"). */
export const clock = (at: string) => new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(new Date(at));

/** The rendered text without the Details disclosures (`data-raw`) and code elements. */
export function visibleText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("[data-raw], code").forEach((n) => n.remove());
  return copy.textContent ?? "";
}
export const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
export const FILE_PATH = /(^|[\s(])~?\/[\w.-]+\//;

/** A fetch answer for a call a file handles itself (undefined: the default stub answers). */
type Extra = (url: string, init?: RequestInit) => Response | undefined;

/** Stubs fetch before each test (a file may pass `extra` to answer some calls itself) and cleans up after. */
export function useHealthFetch(extra?: Extra): void {
  beforeEach(() => {
    health.current = overview();
    health.overviewReads = 0;
    health.healthBody = { checked_at: RESET, checks: [] };
    health.runs = 0;
    health.runBody = null;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const own = extra?.(url, init);
      if (own) return own;
      if (url === "/api/v1/overview") {
        health.overviewReads++;
        return json(200, health.current);
      }
      if (url === "/api/v1/health") return json(200, health.healthBody);
      // Run checks (health.run): counted, and its report becomes what the next read answers.
      if (url === "/api/v1/health/run" && init?.method === "POST") {
        health.runs++;
        health.healthBody = health.runBody;
        return json(200, health.runBody);
      }
      if (url === "/api/v1/session") return json(200, { csrf_token: "t" });
      if (url === "/api/v1/unreviewed-merges") return json(200, { merges: [] });
      if (url === "/api/v1/pauses") return json(200, { pauses: [], csrf_token: null });
      if (url === "/api/v1/model-credential") return json(200, { secrets: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"], csrf_token: "t" });
      return json(404, { error: "Not found." });
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
}

// tsconfig.test.json checks these files without JSX, so the page is built with createElement and its .tsx module is
// loaded by a specifier the node check skips (as tests/ui-pause.test.tsx does).
const PAGE_MODULE = "../web/src/views/pages.js";
const { HealthPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { HealthPage: FunctionComponent };

export function renderHealth(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(HealthPage)));
}

export async function show(tab?: string) {
  history.replaceState(null, "", tab ? `/app/health?tab=${tab}` : "/app/health");
  renderHealth();
  return screen.findByRole("tablist", { name: "Health sections" }, SLOW);
}

export const tabNames = (list: HTMLElement) => within(list).getAllByRole("tab").map((t) => t.textContent);
