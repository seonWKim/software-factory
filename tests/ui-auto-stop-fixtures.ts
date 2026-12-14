// Shared setup for the auto-stop dashboard tests (tests/auto-stop-*.test.ts): the fetch stub, the settings-view and alarm
// builders and the view helpers. It imports only web/ code and test libraries, so no node-only module (the sqlite store)
// enters a jsdom test's module graph.
// The last auto-mode stop (design 03-risk), shown beside the Mode toggle (with its link to the alarm and its button)
// and on its alarm's Needs-you row (the Check group, design 09-dashboard-tasks): one sentence in local time, the
// server's full text behind a Details toggle, and a "⋯" menu of Turn auto back on (the same settings write) and What
// failed. Turn auto back on opens the mode confirmation Dialog (design 09-dashboard-settings, 2026-11-22); only its
// Confirm writes. A burst of agent-run failures stops nothing, so there is no stop: its alarm's row has Show failures.

/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import * as rtl from "@testing-library/react";
import * as query from "@tanstack/react-query";
import { type FunctionComponent, type ReactElement, createElement } from "react";
import { expect, vi } from "vitest";
import type { AutoStop, SettingRow, SettingsView, SystemAction } from "../web/src/api.js";

// tsconfig.test.json checks this file without JSX, so the views are built with createElement and their .tsx modules are
// loaded by a specifier the node check skips (as in ui-settings-page.test.tsx). A test file calls installFetch() in its
// beforeEach, which loads them.
const SETTINGS_MODULE = "../web/src/views/settings.js";
const BANNER_MODULE = "../web/src/views/system-banner.js";
let SettingsPage: FunctionComponent;
let CheckRow: FunctionComponent<{ action: SystemAction }>;
async function loadViews(): Promise<void> {
  SettingsPage = ((await import(/* @vite-ignore */ SETTINGS_MODULE)) as { SettingsPage: FunctionComponent }).SettingsPage;
  CheckRow = ((await import(/* @vite-ignore */ BANNER_MODULE)) as { CheckRow: FunctionComponent<{ action: SystemAction }> }).CheckRow;
}

/** The items of a row's ⋯ menu as [label, data-action]; the menu is closed again after reading. */
export function menuOf(row: HTMLElement): [string | null, string | null][] {
  const more = rtl.within(row).getByRole("button", { name: "More commands" });
  rtl.fireEvent.click(more);
  const items = rtl.within(row).getAllByRole("menuitem").map((m) => [m.textContent, m.getAttribute("data-action")] as [string | null, string | null]);
  rtl.fireEvent.click(more);
  return items;
}

/** The Check group's rows of `actions`, as NeedsList draws them. */
export const checks = (actions: readonly SystemAction[]) => createElement("ul", null, actions.map((action, i) => createElement(CheckRow, { key: i, action })));

export const AT = "2026-11-13T11:52:30.000Z";
export const TOKEN = "tok_stop";
export const row = (key: string, extra: Partial<SettingRow>): SettingRow => ({
  key, description: key, kind: "number", value: "0", source: "default", file_value: null, default_value: "0", applies_at: "the next tick",
  project_settable: false, projects: [], ...extra,
});
export const settingsView = (mode: "auto" | "manual", auto_stop: AutoStop | null): SettingsView => ({
  as_of: AT,
  csrf_token: TOKEN,
  repo: "o/r",
  project: null,
  project_keys: [],
  keys: [
    row("mode", { kind: "mode", value: JSON.stringify(mode), source: "override", default_value: '"manual"', project_settable: true }),
    row("auto_merge_max_tier", {}),
  ],
  pr_only: [],
  file_keys: null,
  ignored: [],
  history: [],
  auto_stop,
});
export const stop = (cause: string): AutoStop => ({ alert_id: "al_1", at: AT, cause });
export const time = new Date(AT).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** The server's full text of an auto-stop alarm (alarmText and its detail). */
export const FULL = "Alarm: back to manual: the checks failed on the base branch after a merge: `npm test` exited 1 on the new tip of `main`";
export const alarm = (auto_stop?: AutoStop): SystemAction => ({
  code: "alarm", text: "Alarm: something", command: "factory doctor", until: null, ...(auto_stop ? { auto_stop } : {}),
});

/** The state the fetch stub reads and records: the settings view it serves and the writes it saw. */
export const stub: { view: SettingsView; posts: { url: string; init: RequestInit }[] } = { view: settingsView("manual", null), posts: [] };

/** Resets the stub and stubs fetch with it; call it in a test file's beforeEach. */
export async function installFetch(): Promise<void> {
  await loadViews();
  stub.posts = [];
  stub.view = settingsView("manual", null);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      stub.posts.push({ url, init });
      return json({ ok: true, lines: ["mode = \"auto\""] });
    }
    if (url === "/api/v1/settings") return json(stub.view);
    if (url === "/api/v1/session") return json({ as_of: AT, csrf_token: "t", commands_enabled: true, actor: "local:me", actor_source: "environment" });
    return new Response("{}", { status: 404 });
  }));
}


export function mount(el: ReactElement) {
  const client = new query.QueryClient({ defaultOptions: { queries: { retry: false } } });
  rtl.render(createElement(query.QueryClientProvider, { client }, el));
}

/** The Settings page's Auto mode card, once loaded. */
export async function modeSection(): Promise<HTMLElement> {
  mount(createElement(SettingsPage));
  return rtl.screen.findByRole("region", { name: "Auto mode" });
}

/** The open mode confirmation Dialog. */
export const modeDialog = () => rtl.screen.getByRole("dialog", { name: "Turn on auto mode?" });

/** Confirms the open mode Dialog and returns the one write it posted; nothing was posted before Confirm. */
export async function confirmAuto() {
  expect(stub.posts).toHaveLength(0);
  await rtl.act(async () => rtl.fireEvent.click(rtl.within(modeDialog()).getByRole("button", { name: "Turn on auto" })));
  expect(stub.posts).toHaveLength(1);
  expect(stub.posts[0]!.url).toBe("/api/v1/settings");
  expect((stub.posts[0]!.init.headers as Record<string, string>)["x-csrf-token"]).toBe(TOKEN);
  return JSON.parse(String(stub.posts[0]!.init.body)) as unknown;
}

/** Clicks "Turn auto back on" in `scope`, which opens the Dialog, and confirms it; returns the write it posted. */
export async function turnAutoOn(scope: HTMLElement) {
  const button = await rtl.within(scope).findByRole("button", { name: "Turn auto back on" });
  await rtl.act(async () => rtl.fireEvent.click(button));
  return confirmAuto();
}

/** The local-time sentence of an auto-stop row. */
export const sentence = (cause: string) => `Auto mode stopped at ${time}: ${cause}`;
