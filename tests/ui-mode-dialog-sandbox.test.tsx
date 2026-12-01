// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, type ReactElement, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_OFF } from "../src/core/health-check.js";
import type { AutoStop, SettingsView } from "../web/src/api.js";
import { AT, TOKEN, settingsView } from "./ui-auto-stop-fixtures.js";

// Turning on auto on a host with no OS sandbox (design 09-dashboard-settings, issue #950): the dashboard's write gets
// Health's one sentence, and the Mode dialog shows it once with one link to Health. Nothing under the Mode switch or in
// the auto-stop note repeats it; Turn on auto stays disabled after the refusal, and a closed dialog reopens clean.
// A fetch stub answers the write as the server does; no live call.
const EDITOR = "../web/src/views/settings/editor.js";
const GENERAL = "../web/src/views/settings/general.js";
const { Editor } = (await import(/* @vite-ignore */ EDITOR)) as {
  Editor: FunctionComponent<{ row: SettingsView["keys"][number]; label: string; value: string; token: string }>;
};
const { AutoStopNote } = (await import(/* @vite-ignore */ GENERAL)) as {
  AutoStopNote: FunctionComponent<{ stop: AutoStop; view: SettingsView | undefined }>;
};

/** Criterion 2's check: a shell command, the CLI's doctor or a bare URL. */
const MACHINERY = /\bapt\b|factory doctor|https?:\/\//;

const occurrences = (text: string, part: string) => text.split(part).length - 1;

let posts = 0;
beforeEach(() => {
  posts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        return new Response(JSON.stringify({ error: `refused: ${SANDBOX_OFF}` }), { status: 422, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(settingsView("manual", null)), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(el: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, el));
}

/** Confirms the open dialog, then checks the refusal it shows: one sentence, one Health link, nothing else. */
async function refuse(card: HTMLElement): Promise<HTMLElement> {
  const dialog = screen.getByRole("dialog", { name: "Turn on auto mode?" });
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Turn on auto" })));
  expect(posts).toBe(1);
  const alert = within(dialog).getByRole("alert");
  expect(alert.textContent).toBe(`${SANDBOX_OFF} How to install it`);
  const link = within(alert).getByRole("link", { name: "How to install it" });
  expect(link.getAttribute("href")).toBe("/app/health");
  expect(dialog.textContent ?? "").not.toMatch(MACHINERY);
  // Once on the page: the dialog holds it, the card under the switch does not repeat it.
  expect(occurrences(document.body.textContent ?? "", SANDBOX_OFF)).toBe(1);
  expect(occurrences(dialog.textContent ?? "", SANDBOX_OFF)).toBe(1);
  expect(card.textContent ?? "").not.toContain(SANDBOX_OFF);
  expect(card.textContent ?? "").not.toMatch(MACHINERY);
  expect(within(card).queryByRole("alert")).toBeNull();
  // Turn on auto stays disabled after the refusal; Cancel still closes.
  expect((within(dialog).getByRole("button", { name: "Turn on auto" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.textContent ?? "").not.toContain(SANDBOX_OFF);
  return card;
}

/** The reopened dialog starts clean: no refusal, Turn on auto enabled. */
function clean(): void {
  const dialog = screen.getByRole("dialog", { name: "Turn on auto mode?" });
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(dialog.textContent ?? "").not.toContain(SANDBOX_OFF);
  expect((within(dialog).getByRole("button", { name: "Turn on auto" }) as HTMLButtonElement).disabled).toBe(false);
}

describe("auto mode refused on a host with no OS sandbox", () => {
  it("the Mode switch's dialog shows the sentence once with a Health link; the card does not repeat it", async () => {
    const view = settingsView("manual", null);
    const { container } = mount(createElement(Editor, { row: view.keys[0]!, label: "Mode", value: '"manual"', token: TOKEN }));
    fireEvent.click(screen.getByRole("switch", { name: "Mode" }));
    await refuse(container);
    fireEvent.click(screen.getByRole("switch", { name: "Mode" }));
    clean();
  });

  it("the auto-stop note's Turn auto back on opens the same dialog; the note does not repeat the refusal", async () => {
    const view = settingsView("manual", null);
    const stop: AutoStop = { at: AT, cause: "red_main", alert_id: "al_1" };
    const { container } = mount(createElement(AutoStopNote, { stop, view }));
    fireEvent.click(screen.getByRole("button", { name: "Turn auto back on" }));
    await refuse(container);
    fireEvent.click(screen.getByRole("button", { name: "Turn auto back on" }));
    clean();
  });
});
