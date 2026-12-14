// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

type Body = { action: "set"; key: string; value: string } | { action: "reset"; key: string } | { action: "edit-file"; key: string; value: string; confirm: boolean } | { action: "project-label"; value: string };

// Loaded by a specifier the node typecheck skips, as in tests/ui-settings-page.test.tsx.
const MODULE = "../web/src/views/settings-file-keys.js";
const EDITOR = "../web/src/views/settings/editor.js";
const { Editor } = (await import(/* @vite-ignore */ EDITOR)) as {
  Editor: FunctionComponent<{ row: { key: string; kind: string }; label: string; value: string; token: string }>;
};
const { Outcome, useWrite } = (await import(/* @vite-ignore */ MODULE)) as {
  Outcome: FunctionComponent<{ error: string | null; done: string | null }>;
  useWrite: (token: string) => { done: string | null; error: string | null; write: (body: Body) => Promise<boolean> };
};

// The confirmation after a Settings write is composed from the request (the key's label and the value sent), never
// the CLI line the API returns (design 09-dashboard-settings). A fetch stub answers; no live call.
const CLI_LINE = 'quiet_hours = "23:00-06:00" (override; was "", default)';
const SNAKE = /[a-z]+_[a-z]+/;

function Probe({ body }: { body: Body }) {
  const { done, error, write } = useWrite("tok");
  return createElement("div", null, createElement("button", { onClick: () => void write(body) }, "go"), createElement(Outcome, { error, done }));
}

async function confirm(body: Body): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, lines: [CLI_LINE] }), { status: 200, headers: { "content-type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(Probe, { body })));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "go" })));
  return (await screen.findByRole("status")).textContent ?? "";
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings confirmations", () => {
  it("a set names the label and the value in plain words", async () => {
    const text = await confirm({ action: "set", key: "quiet_hours", value: JSON.stringify("23:00-06:00") });
    expect(text).toBe("Quiet hours saved: 23:00-06:00");
    expect(text).not.toMatch(SNAKE);
    expect(text).not.toMatch(/override|default\)|source|"/);
  });

  it("a reset says the setting is back to the default", async () => {
    const text = await confirm({ action: "reset", key: "quiet_hours" });
    expect(text).toBe("Quiet hours back to the default.");
    expect(text).not.toMatch(SNAKE);
  });

  it("a file-only key save says it applies once merged", async () => {
    const text = await confirm({ action: "edit-file", key: "hotspot_paths", value: '["src/"]', confirm: false });
    expect(text).toBe("Hotspot paths saved. It applies once you merge it.");
    expect(text).not.toMatch(SNAKE);
  });

  it("a project label save reads plainly", async () => {
    expect(await confirm({ action: "project-label", value: "github.com/o/r" })).toBe("Project saved.");
  });

  it("the risk level is four radios and choosing one saves it as text", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(Editor, { row: { key: "auto_merge_max_tier", kind: "number" }, label: "Risk", value: "2", token: "tok" })));
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.parentElement?.textContent)).toEqual(["None", "Docs and tests only", "A small local code change", "Core logic, config, prompts or gates"]);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.map((r) => r.checked)).toEqual([false, false, true, false]);
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Docs and tests only" })));
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ action: "set", key: "auto_merge_max_tier", value: "1" });
    expect(document.body.textContent).not.toContain("Pick a risk level from 0 to 3");
  });

  it("a risk-level save confirms with the field's words and the option's text, not the number", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(Editor, { row: { key: "auto_merge_max_tier", kind: "number" }, label: "Risk", value: "2", token: "tok" })));
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Docs and tests only" })));
    expect((await screen.findByRole("status")).textContent).toBe("Merge on its own up to: Docs and tests only");
  });

  it("a keyboard move across the risk levels keeps each radio enabled and focused through its save, and ignores a press while saving", async () => {
    // A held answer per save, so the test can look at the group while a save is in flight.
    const pending: (() => void)[] = [];
    const fetch = vi.fn(() => new Promise<Response>((resolve) => pending.push(() => resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })))));
    vi.stubGlobal("fetch", fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const editor = (value: string) => createElement(QueryClientProvider, { client }, createElement(Editor, { row: { key: "auto_merge_max_tier", kind: "number" }, label: "Risk", value, token: "tok" }));
    const view = render(editor("0"));
    const group = screen.getByRole("radiogroup");
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    for (const [i, radio] of radios.entries()) {
      if (i === 0) continue;
      // ArrowDown moves focus to the next radio and checks it, which fires its change.
      radio.focus();
      await act(async () => fireEvent.click(radio));
      expect(fetch).toHaveBeenCalledTimes(i);
      expect(radios.every((r) => !r.disabled)).toBe(true);
      expect(document.activeElement).toBe(radio);
      // A second press during the save is ignored.
      await act(async () => fireEvent.click(radios[i === 1 ? 0 : 1]!));
      expect(fetch).toHaveBeenCalledTimes(i);
      await act(async () => pending.shift()?.());
      view.rerender(editor(String(i)));
      expect(group.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(radio);
    }
  });

  it("a risk-level save that fails for another reason shows that reason, not the range sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "refused: CSRF check failed" }), { status: 403, headers: { "content-type": "application/json" } })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(Editor, { row: { key: "auto_merge_max_tier", kind: "number" }, label: "Risk", value: "2", token: "tok" })));
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Core logic, config, prompts or gates" })));
    expect((await screen.findByRole("alert")).textContent).toBe("CSRF check failed");
  });
});
