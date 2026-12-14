// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The learned-value line under a per-project setting (design 09-dashboard-settings): what the factory set, after how many
// failed runs, and whether it uses it. Loaded by a specifier the node typecheck skips, as in ui-settings-page.test.tsx.
type Learned = { project: string; value: string; source: string; evidence_runs: { run_id: string; item: { id: string; title: string } | null }[]; set_at: string };
const MODULE = "../web/src/views/settings/advanced.js";
const { LearnedLayer } = (await import(/* @vite-ignore */ MODULE)) as { LearnedLayer: FunctionComponent<{ row: object; learned: Learned; view: object }> };

const RUNS = [
  { run_id: "run_a1", item: { id: "wi_one", title: "Add a calendar view" } },
  { run_id: "run_b2", item: { id: "wi_two", title: "Split the store" } },
  { run_id: "run_c3", item: null },
];

/** The line for a learned value of 800. */
function show(source: string, evidence_runs = RUNS): HTMLElement {
  const learned = { project: "github.com/o/r", value: "800", source, evidence_runs, set_at: "2026-11-07T00:00:00.000Z" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(LearnedLayer, { row: { key: "max_diff_lines" }, learned, view: { csrf_token: "tok", repo: "o/r" } })));
  return document.querySelector<HTMLElement>("[data-learned]")!;
}
const summary = (text: string) => screen.getByText(text).closest("summary")!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a setting's learned value", () => {
  it("in force: says what the factory set, after how many failed runs, and that it uses it", () => {
    const line = show("learned");
    expect(line.textContent).toContain("The factory set this to 800 after 3 failed runs, and now uses it.");
    expect(within(line).getByText("In force")).not.toBeNull();
  });

  it.each([["project", "your project setting"], ["defaults", "your config file"], ["built-in", "your global setting"]])("kept out by %s: names %s as the stricter one", (source, words) => {
    const line = show(source, RUNS.slice(0, 1));
    expect(line.textContent).toContain(`The factory suggests 800 after 1 failed run, but ${words} is stricter, so it keeps that one.`);
    expect(within(line).getByText("Not in force")).not.toBeNull();
    expect(line.textContent).not.toMatch(/learned:|is tighter/);
  });

  it.each([["learned", "The factory set this to 800, and now uses it."], ["project", "The factory suggests 800, but your project setting is stricter, so it keeps that one."]])("with no stored runs (%s): the sentence names none and nothing opens", (source, text) => {
    const line = show(source, []);
    expect(line.textContent).toContain(text);
    expect(line.querySelector("details")).toBeNull();
  });

  it("the sentence and the badge share one baseline row", () => {
    show("learned");
    const row = screen.getByText("In force").closest(".items-baseline")!;
    expect(row.classList.contains("flex")).toBe(true);
    expect(row.textContent).toContain("now uses it");
  });

  it("lists each run's item title as a link; the run IDs are in the document only once Details is open", () => {
    const line = show("learned");
    fireEvent.click(summary("Runs behind this"));
    expect(within(line).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Add a calendar view", "/app/items/wi_one"],
      ["Split the store", "/app/items/wi_two"],
    ]);
    expect(line.textContent).toContain("A task that is no longer stored");
    expect(line.textContent).not.toMatch(/run_|wi_/);
    fireEvent.click(summary("Details"));
    for (const r of RUNS) expect(line.textContent).toContain(r.run_id);
  });

  it("Forget what it learned sends the learned reset for the project", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true, lines: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const button = within(show("learned")).getByRole("button", { name: /^Forget what it learned for / });
    expect(button.textContent).toBe("Forget what it learned");
    await act(async () => fireEvent.click(button));
    const post = fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ action: "reset", key: "max_diff_lines", project: "o/r", learned: true });
  });
});
