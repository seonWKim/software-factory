// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingRow, SettingsView } from "../web/src/api.js";
import { PR_ONLY_KEYS } from "../src/core/settings.js"; import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import { ADVANCED_GROUPS, GROUP_KEYS, appliesKey } from "../web/src/views/settings/advanced-groups.js";
import { modelSummary } from "../web/src/views/settings/values.js";
import { type MessageKey, en } from "../web/src/i18n/en.js";
import { keyHelp, keyLabel, keyWhen } from "../web/src/lib/key-label.js";

// tsconfig.test.json checks this file without JSX (only tests/ui-shell.test.tsx is checked with web/tsconfig.json),
// so the page is built with createElement and its .tsx module is loaded by a specifier the node check skips.
const PAGE_MODULE = "../web/src/views/settings.js";
const { SettingsPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { SettingsPage: FunctionComponent };

// The Settings page (issue #236, design §8 and §9): a row per settable key with value, source and "applies at",
// the PR-only keys read-only, the audit history, and writes as POST /api/v1/settings with the CSRF token, a
// refusal shown next to its field.

const AT = "2026-11-07T00:00:00.000Z";
const TOKEN = "tok_abc";
// Descriptions that exist only in this fixture: the page must show the API's text, not its own.
const DESC = (key: string) => `fixture-only description of ${key}`;
const MODEL_BY = '{"triage":"cheap","implement":{"1":"standard","4":"strong"},"review":"standard","retry_up":true}';
const row = (key: string, extra: Partial<SettingRow> = {}): SettingRow => ({
  key, description: DESC(key), kind: "number", value: "3", source: "file", file_value: "3", default_value: "3", applies_at: "the controller's next decision",
  project_settable: false, projects: [], ...extra,
});
const view: SettingsView = {
  as_of: AT,
  csrf_token: TOKEN,
  repo: "o/r",
  project: "github.com/o/r",
  project_keys: ["max_attempts", "max_diff_lines", "max_diff_files"],
  keys: [
    row("max_attempts", { project_settable: true, projects: [{ project: "github.com/o/r", value: "2", source: "override" }] }),
    row("max_loops", { value: "4", source: "override" }),
    row("tick_ms", { value: "2000", source: "default", file_value: null, default_value: "2000", applies_at: "the next tick" }),
    row("workers", { value: "5", max: 8, capped_at: null, applies_at: "the worker pool's next tick" }),
    row("models", { kind: "models", value: '{"cheap":"haiku","standard":"sonnet","strong":"opus"}', source: "default", file_value: null, applies_at: "the next run that starts" }),
    row("model_by", { kind: "json", value: MODEL_BY, file_value: MODEL_BY, default_value: MODEL_BY, applies_at: "the next run that starts" }),
    row("hold_policy", { kind: "json", value: '{"mode":"hold"}', source: "override", file_value: null, default_value: '{"mode":"run_after_minutes","minutes":120}', applies_at: "the next claim" }),
    row("message_style", { kind: "text", value: '"Short."', file_value: '"Short."', default_value: '""' }),
    row("phases_auto_approve", { kind: "boolean", value: "false", source: "default", file_value: null, applies_at: "the next phase spec triage writes" }),
    row("auto_grant_test_paths", { kind: "boolean", value: "true", default_value: "true", file_value: null, source: "default" }),
    row("test_globs", { kind: "list", value: '["tests/**","**/*.test.*"]', default_value: '["tests/**"]', file_value: null, source: "default" }),
    row("intake_label", { kind: "text", value: '"factory"', file_value: '"factory"', default_value: "null" }),
    row("retry_max_ms", { value: "1800000", file_value: "1800000", default_value: "1800000", applies_at: "the next retry" }),
    row("run_timeout_ms", { value: "5400000", source: "override", file_value: "3600000", default_value: "3600000", applies_at: "the next run that starts" }),
  ],
  pr_only: [
    { key: "plugins", description: DESC("plugins") },
    { key: "secrets", description: DESC("secrets") },
    { key: "deny_paths", description: DESC("deny_paths") },
    { key: "auth", description: DESC("auth") },
  ],
  file_keys: {
    editable: [
      { key: "plugins", value: '{"secrets":"env-file","runner":"claude-code","source":["local","slack"]}' },
      { key: "models", value: '{"cheap":"haiku","standard":"sonnet","strong":"opus"}' },
      { key: "model_by", value: '{"triage":"cheap","implement":{"1":"standard"},"retry_up":true}' },
      { key: "slack", value: '{"channels":["C1"]}' },
      { key: "repo.install_command", value: '["npm","ci"]' },
      { key: "repo.test_command", value: '["sh","-c","npm test"]' },
      { key: "repo.check_commands", value: '[["npm","run","typecheck"],["npm","test"]]' },
      { key: "repo.path", value: '"."' },
      { key: "toolchain", value: '{"env":{"CI":"1"},"warm_command":["npm","ci"]}' },
      { key: "dials", value: '{"spec_gate_min_tier":1,"auto_merge_max_tier":0}' },
      { key: "floors", value: '[{"prefix":"prompts/","tier":3}]' },
      { key: "permissions", value: '{"grants":["static"],"static":{"roles":{}}}' },
      { key: "hotspot_paths", value: '["src/core/"]' },
      { key: "mechanical_paths", value: null },
      { key: "path_companions", value: '[{"when":"docs/design.md","also":["docs/design/"]}]' },
    ],
    read_only: [
      { key: "store", value: '{"type":"sqlite"}' }, { key: "env", value: '"local"' }, { key: "state_dir", value: '".factory"' }, { key: "worktrees_dir", value: '".worktrees"' },
      { key: "ui", value: '{"port":4310}' }, { key: "outbound.batching", value: null }, { key: "cli_user", value: '"local:owner"' },
    ],
    plugins: [
      { kind: "secrets", interface: "SecretStore", guard: true, names: ["env-file", "keychain"], selected: "env-file" },
      { kind: "runner", interface: "AgentRunner", guard: false, names: ["claude-code", "fake"], selected: "claude-code" },
      { kind: "source", interface: "SourceAdapter", guard: false, names: ["local", "slack", "github-issues"], selected: "local" },
      { kind: "capability", interface: "CapabilitySearch", guard: false, names: ["bm25", "none"], selected: "bm25" },
    ],
  },
  ignored: [],
  history: [
    { seq: 2, at: AT, actor: "local:owner", key: "max_loops", project: null, old_value: null, new_value: "4" },
    { seq: 1, at: AT, actor: "local:owner", key: "max_attempts", project: "github.com/o/r", old_value: "3", new_value: null },
  ],
};

let posts: { url: string; init: RequestInit }[] = [];
const ON = { as_of: "2026-11-08T00:00:00Z", csrf_token: "t", commands_enabled: true, actor: "local:me@example.com", actor_source: "environment" };
let session: Record<string, unknown> = ON;
let answer: { status: number; body: unknown } = { status: 200, body: { ok: true, lines: ["saved"] } };
const CONTEXTS = { source: "settings", contexts: [{ name: "notes", path: "/home/o/notes", enabled: true, on: true }, { name: "wiki", path: "/home/o/wiki", enabled: false, on: false }] };
let contexts: unknown = CONTEXTS;

beforeEach(() => {
  posts = [];
  session = ON;
  contexts = CONTEXTS;
  answer = { status: 200, body: { ok: true, lines: ["max_loops = 5 (override; was 4, override)"] } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, init });
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/v1/settings") return new Response(JSON.stringify(view), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("/api/v1/items/")) return new Response(JSON.stringify({ item: { merge: { enabled: true, reason: null } } }), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "/api/v1/calendar") return new Response(JSON.stringify({ plugins: [{ name: "google-calendar", connected: false, default_client: true, synced_at: null, error: null, attempt: null }] }), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "/api/v1/contexts") return new Response(JSON.stringify(contexts), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "/api/v1/session") return new Response(JSON.stringify(session), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 404 });
  }));
});

let afterEachReset: () => void = () => undefined;
afterEach(() => {
  afterEachReset();
  afterEachReset = () => undefined;
  cleanup();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

/** The page open on a tab (the `tab` query parameter, as a reload or a link would have it). */
async function show(tab: string | null = "advanced") {
  // null: leave the URL as it is, as a reload does.
  if (tab !== null) history.replaceState(null, "", tab === "" ? "/app/settings" : `/app/settings?tab=${tab}`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(SettingsPage)));
  // Advanced: the column of its blocks (the goal groups, then Where settings live), found by its first group.
  return tab === "advanced" || tab === null ? (await screen.findByRole("region", { name: "Speed" })).parentElement! : screen.findByRole("tablist");
}

const PR_ONLY = "Change only by a reviewed pull request";
/** The PR-only sub-section of Where settings live. */
const prOnlySection = () => document.querySelector<HTMLElement>("[data-pr-only]")!;
/** The settable keys' rows on the page, every group (Internals included), in page order. */
const settableRows = () => [...document.querySelectorAll<HTMLElement>("[data-group] tr[data-key]")];
/** Opens a Select, reads its options (each option's `value` is its choice), and closes it with Esc. */
const optionsOf = (select: HTMLElement) => {
  fireEvent.click(select);
  const options = within(screen.getByRole("listbox")).getAllByRole<HTMLButtonElement>("option");
  fireEvent.keyDown(select, { key: "Escape" });
  return options;
};
/** Opens a Select and picks the option whose value is `value`. */
const pick = (select: HTMLElement, value: string) => {
  fireEvent.click(select);
  fireEvent.click(within(screen.getByRole("listbox")).getAllByRole<HTMLButtonElement>("option").find((o) => o.value === value)!);
};
// A key's row, whichever group holds it: each group is a table of its own.
const rowOf = (table: HTMLElement, key: string) => table.ownerDocument.querySelector<HTMLElement>(`tr[data-key="${key}"]`)!;
const selectedTab = () => screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true")!.textContent;
/** The names of the page's top-level sections, in page order. */
const regions = () => [...document.querySelectorAll<HTMLElement>("section[aria-label]")].map((e) => e.getAttribute("aria-label")!);
/** A key row's File value, shown behind its Details. */
const fileValue = (row: HTMLElement) => row.querySelectorAll("details[data-details] dd")[2]!;

describe("Settings page", () => {
  it("has a Commands from the page section (#page-commands) under Where settings live: who commands act as, and and no how-to-act sentence", async () => {
    await show();
    const section = document.querySelector<HTMLElement>("#page-commands")!;
    expect(section.closest("section")!.getAttribute("aria-label")).toBe("Where settings live");
    expect(within(section).getByRole("heading", { level: 3, name: "Commands from the page" })).not.toBeNull();
    await waitFor(() => expect(section.textContent).toContain("Commands act as local:me@example.com (from environment)"));
    expect(section.textContent).not.toContain("ui.user_id");
    expect(section.textContent).not.toContain("another user");
  });

  it("says commands are off when the session has no actor", async () => {
    session = { ...session, commands_enabled: false, actor: null, actor_source: null };
    await show();
    const section = document.querySelector<HTMLElement>("#page-commands")!;
    await waitFor(() => expect(section.textContent).toContain("Item commands are off"));
  });

  it("shows a row per settable key with its value, source and applies-at", async () => {
    const table = await show();
    const rowKeys = settableRows().map((r) => r.getAttribute("data-key"));
    expect([...rowKeys].sort()).toEqual(view.keys.map((k) => k.key).sort());
    const loops = rowOf(table, "max_loops");
    expect((within(loops).getByLabelText(`${keyLabel("max_loops")}`) as HTMLInputElement).value).toBe("4");
    // A changed value: the Changed pill beside its name, and the word "override" nowhere in the row.
    expect(loops.querySelector("td")!.textContent).toContain("Changed");
    expect(loops.textContent).toContain("Changed on this page");
    expect(loops.textContent).not.toContain("override");
    expect(loops.textContent).toContain("within a minute");
    const tick = rowOf(table, "tick_ms");
    expect(tick.textContent).toContain("Built-in default");
    expect(tick.textContent).toContain("default: 2s");
    expect(tick.textContent).toContain("within a minute");
    expect(tick.querySelector("td")!.textContent).not.toContain("Changed");
    // A long unbroken value may break anywhere, so the table fits its card at 1280 px and Reset keeps its 12 px.
    expect(within(fileValue(tick) as HTMLElement).getByText("2s", { selector: "span" }).className.split(" ")).toContain("wrap-anywhere");
    // Reset only where an override exists.
    expect(within(loops).queryByRole("button", { name: `Reset ${keyLabel("max_loops")}` })).not.toBeNull();
    expect(within(tick).queryByRole("button", { name: /^Reset/ })).toBeNull();
    // workers names its max_workers limit; models has a text field per tier; model_by a JSON field; a switch for the boolean.
    expect(rowOf(table, "workers").textContent).toContain("1 to 8");
    for (const t of ["cheap", "standard", "strong"]) expect(within(rowOf(table, "models")).getByLabelText(`${keyLabel("models")} ${t}`)).not.toBeNull();
    expect((within(rowOf(table, "models")).getByLabelText(`${keyLabel("models")} strong`) as HTMLInputElement).value).toBe("opus");
    expect(within(rowOf(table, "model_by")).getByLabelText(`${keyLabel("model_by")}`).tagName).toBe("TEXTAREA");
    const grant = within(rowOf(table, "auto_grant_test_paths")).getByRole("switch", { name: `${keyLabel("auto_grant_test_paths")}` });
    expect(grant.getAttribute("aria-checked")).toBe("true");
    // A string list: its items as chips in the row and Edit; the text fields, Add and Remove only in the Edit Dialog.
    const globs = rowOf(table, "test_globs");
    expect([...globs.querySelectorAll("[data-chips] li")].map((li) => li.textContent)).toEqual(["tests/**", "**/*.test.*"]);
    expect(globs.querySelectorAll("input")).toHaveLength(0);
    fireEvent.click(within(globs).getByRole("button", { name: `Edit ${keyLabel("test_globs")}` }));
    const dialog = document.querySelector<HTMLElement>("dialog[data-dialog]")!;
    expect(within(dialog).getByLabelText(`${keyLabel("test_globs")} 2`)).not.toBeNull();
    expect(within(dialog).getByRole("button", { name: `Add to ${keyLabel("test_globs")}` })).not.toBeNull();
    expect(within(dialog).getByRole("button", { name: `Remove ${keyLabel("test_globs")} 1` })).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const label = within(rowOf(table, "intake_label")).getByLabelText(`${keyLabel("intake_label")}`) as HTMLInputElement;
    expect(label.tagName).toBe("INPUT");
    expect(label.type).toBe("text");
    expect(label.value).toBe("factory");
    expect(table.querySelectorAll('input[type="number"]').length).toBeGreaterThan(0);
    for (const k of ["auto_grant_test_paths", "test_globs", "intake_label"]) expect(rowOf(table, k).querySelector('input[type="number"]'), k).toBeNull();
    const sw = within(rowOf(table, "phases_auto_approve")).getByRole("switch", { name: `${keyLabel("phases_auto_approve")}` });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    // The project value of a per-project key, with its own reset.
    const att = rowOf(table, "max_attempts");
    expect(att.textContent).toContain("This project: 2");
    expect(within(att).getByRole("button", { name: `Reset ${keyLabel("max_attempts")} for o/r` })).not.toBeNull();
  });

  it("logs no console error or warning on render with a boolean and a list value (no 'cannot be parsed')", async () => {
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    try {
      const table = await show();
      await waitFor(() => expect(within(rowOf(table, "auto_grant_test_paths")).getByRole("switch")).not.toBeNull());
      expect(rowOf(table, "test_globs").querySelectorAll("[data-chips] li").length).toBeGreaterThan(0);
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("the models form is a two-column grid (tier | 7rem field, 8 px by 12 px) with Save in its own button row 12 px below", async () => {
    const table = await show();
    const models = rowOf(table, "models");
    const grid = models.querySelector<HTMLElement>("[data-tiers]")!;
    expect(grid.className.split(" ")).toEqual(expect.arrayContaining(["grid", "grid-cols-[max-content_7rem]", "gap-x-2", "gap-y-3"]));
    // Each tier is a label cell then its field cell, so the three fields share one column and start at one x.
    expect([...grid.children].map((c) => c.tagName)).toEqual(["LABEL", "INPUT", "LABEL", "INPUT", "LABEL", "INPUT"]);
    for (const t of ["cheap", "standard", "strong"]) expect(within(grid).getByLabelText(`${keyLabel("models")} ${t}`).className).toContain("w-full");
    const save = within(models).getByRole("button", { name: `Save ${keyLabel("models")}` });
    expect(grid.contains(save)).toBe(false);
    const row = save.parentElement!;
    expect(row.previousElementSibling).toBe(grid);
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex", "gap-2"]));
    expect(row.parentElement!.className.split(" ")).toContain("space-y-3");
  });

  it("lists the remaining PR-only keys read-only, with no control, and says the editable keys change through a local branch", async () => {
    await show();
    const section = prOnlySection();
    expect(section.textContent).toContain("These change only through a reviewed pull request to the config file");
    expect(section.textContent).toContain("change through a local branch you merge");
    const pr = screen.getByRole("table", { name: PR_ONLY });
    // deny_paths is built at load, never a file key: it stays here with its description, as auth does.
    for (const key of ["deny_paths", "auth"]) {
      const r = pr.querySelector<HTMLElement>(`tr[data-key="${key}"]`)!;
      expect(r.textContent).toContain(DESC(key));
      expect(r.querySelectorAll("input, button, textarea, select, [role=switch]")).toHaveLength(0);
    }
    // The keys the typed form edits (plugins and the guard secrets) leave the table.
    for (const key of ["plugins", "secrets"]) expect(pr.querySelector(`tr[data-key="${key}"]`), key).toBeNull();
  });

  it("shows each key's description from the catalog under its label; PR-only rows keep the API's text", async () => {
    const table = await show();
    for (const k of view.keys) {
      const cell = rowOf(table, k.key).querySelector("td")!;
      expect(cell.textContent).toContain(keyLabel(k.key));
      expect(cell.textContent).toContain(en[`key.${k.key}.help` as MessageKey]);
    }
    const pr = screen.getByRole("table", { name: PR_ONLY });
    for (const key of ["deny_paths", "auth"]) {
      const cell = pr.querySelector<HTMLElement>(`tr[data-key="${key}"] td`)!;
      expect(cell.textContent).toContain(DESC(key));
    }
    // Always in the page, not behind a hover or a breakpoint.
    const p = screen.getByText(keyHelp("max_loops", ""));
    expect(p.className).not.toMatch(/(^|\s)(hidden|sr-only|group-hover:|sm:|md:|lg:)/);
  });

  it("shows every millisecond key's value as a duration with its unit, and still its description", async () => {
    const table = await show();
    const duration = (key: string) => rowOf(table, key).querySelector("[data-duration]")?.textContent ?? null;
    expect(duration("run_timeout_ms")).toBe("1h 30m");
    expect(duration("retry_max_ms")).toBe("30m");
    expect(duration("tick_ms")).toBe("2s");
    for (const k of view.keys.filter((r) => r.key.endsWith("_ms"))) {
      expect(duration(k.key), k.key).not.toBeNull();
      expect(rowOf(table, k.key).querySelector("td")!.textContent).toContain(keyHelp(k.key, ""));
    }
    // Keys that are not milliseconds show no duration.
    for (const key of ["max_loops", "workers", "phases_auto_approve"]) expect(duration(key), key).toBeNull();
  });

  it("lists the audit history", async () => {
    await show();
    const h = screen.getByRole("table", { name: "History" });
    const rows = h.querySelectorAll("tbody > tr");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("local:owner");
    expect(rows[0]!.textContent).toContain("(not changed) → 4");
    expect(rows[1]!.textContent).toContain(`${keyLabel("max_attempts")} for github.com/o/r`);
    expect(rows[1]!.textContent).toContain("reset (was 3)");
  });

  it("saves with POST /api/v1/settings, the CSRF token and JSON", async () => {
    const table = await show();
    const loops = rowOf(table, "max_loops");
    fireEvent.change(within(loops).getByLabelText(`${keyLabel("max_loops")}`), { target: { value: "5" } });
    await act(async () => fireEvent.click(within(loops).getByRole("button", { name: `Save ${keyLabel("max_loops")}` })));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe("/api/v1/settings");
    const headers = posts[0]!.init.headers as Record<string, string>;
    expect(headers["x-csrf-token"]).toBe(TOKEN);
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(posts[0]!.init.body as string)).toEqual({ action: "set", key: "max_loops", value: "5" });
    expect(within(loops).getByRole("status").textContent).toBe("Review rounds saved: 5");

    await act(async () => fireEvent.click(within(rowOf(table, "phases_auto_approve")).getByRole("switch")));
    expect(JSON.parse(posts[1]!.init.body as string)).toEqual({ action: "set", key: "phases_auto_approve", value: "true" });

    const models = rowOf(table, "models");
    fireEvent.change(within(models).getByLabelText(`${keyLabel("models")} cheap`), { target: { value: "small" } });
    await act(async () => fireEvent.click(within(models).getByRole("button", { name: `Save ${keyLabel("models")}` })));
    expect(JSON.parse(JSON.parse(posts[2]!.init.body as string).value)).toEqual({ cheap: "small", standard: "sonnet", strong: "opus" });

    const att = rowOf(table, "max_attempts");
    fireEvent.change(within(att).getByLabelText(`${keyLabel("max_attempts")} for o/r`), { target: { value: "1" } });
    await act(async () => fireEvent.click(within(att).getByRole("button", { name: `Save ${keyLabel("max_attempts")} for o/r` })));
    expect(JSON.parse(posts[3]!.init.body as string)).toEqual({ action: "set", key: "max_attempts", value: "1", project: "o/r" });

    await act(async () => fireEvent.click(within(loops).getByRole("button", { name: `Reset ${keyLabel("max_loops")}` })));
    expect(JSON.parse(posts[4]!.init.body as string)).toEqual({ action: "reset", key: "max_loops" });
  });

  it("confirms a reset in a status region that outlives the Reset button, global and per project", async () => {
    const table = await show();
    const keys = view.keys;
    const saved = keys.map((k) => ({ ...k }));
    afterEachReset = () => keys.forEach((k, i) => Object.assign(k, saved[i]));
    // A successful POST turns the row's source into default, as the server does.
    const original = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const r = await original(url, init);
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as { key: string; project?: string };
        const k = keys.find((x) => x.key === body.key)!;
        if (body.project === undefined) k.source = "default";
        else k.projects = k.projects.map((p) => ({ ...p, source: "file" as const }));
      }
      return r;
    }));
    for (const [key, name] of [["max_loops", keyLabel("max_loops")], ["max_attempts", `${keyLabel("max_attempts")} for o/r`]] as const) {
      const row = rowOf(table, key);
      await act(async () => fireEvent.click(within(row).getByRole("button", { name: `Reset ${name}` })));
      await waitFor(() => expect(within(rowOf(table, key)).queryByRole("button", { name: `Reset ${name}` })).toBeNull());
      const text = within(rowOf(table, key)).getByRole("status").textContent!;
      expect(text).toBe(`${keyLabel(key)} back to the default.`);
      expect(text).not.toMatch(/[a-z]+_[a-z]+/);
    }
  });

  it("shows a refusal next to the field it came from", async () => {
    const table = await show();
    answer = { status: 422, body: { error: "refused: workers 9 is above the config file's max_workers (8)" } };
    const workers = rowOf(table, "workers");
    fireEvent.change(within(workers).getByLabelText(`${keyLabel("workers")}`), { target: { value: "9" } });
    await act(async () => fireEvent.click(within(workers).getByRole("button", { name: `Save ${keyLabel("workers")}` })));
    expect(within(workers).getByRole("alert").textContent).toBe(`workers 9 is above the config file's max workers (8)`);
    expect(within(rowOf(table, "max_loops")).queryByRole("alert")).toBeNull();
  });

  it("shows an object value as one line per entry behind a summary, and edits it as pretty-printed JSON", async () => {
    const table = await show();
    const modelBy = rowOf(table, "model_by");
    // The file value: a summary of the keys, opening to `path → value` lines with nested objects flattened.
    const file = fileValue(modelBy);
    expect(file.querySelector("summary")!.textContent).toBe("4 keys: triage, implement, review, retry_up");
    const lines = [...file.querySelectorAll("[data-entries] dt")].map((dt) => `${dt.textContent} → ${dt.nextElementSibling!.textContent}`);
    expect(lines).toEqual(["triage → cheap", "implement.1 → standard", "implement.4 → strong", "review → standard", "retry_up → true"]);
    expect(file.textContent).not.toContain(MODEL_BY);
    // The edit field: one entry per line, behind its own summary.
    const field = within(modelBy).getByLabelText(`${keyLabel("model_by")}`) as HTMLTextAreaElement;
    expect(field.value).toBe(JSON.stringify(JSON.parse(MODEL_BY), null, 2));
    expect(field.closest("details")!.querySelector("summary")!.textContent).toContain("Planning: cheap");
    // A short object is listed in full, with no summary; its default too.
    const hold = rowOf(table, "hold_policy");
    expect(hold.querySelectorAll("summary")).toHaveLength(1); // its Details only
    expect(fileValue(hold).textContent).toBe("default: moderun_after_minutesminutes120");
  });

  it("shows a millisecond key's File value like its Value (30m), and an empty File value or default as empty", async () => {
    const table = await show();
    expect(fileValue(rowOf(table, "retry_max_ms")).textContent).toBe("30m");
    expect(rowOf(table, "retry_max_ms").textContent).not.toContain("1800000 ");
    // message_style's file value is set; an empty default shows as one form: default: empty.
    const style = rowOf(table, "message_style");
    expect(fileValue(style).textContent).toBe('"Short."');
    view.keys.find((k) => k.key === "message_style")!.file_value = null;
    cleanup();
    const again = await show();
    expect(fileValue(rowOf(again, "message_style")).textContent).toBe("default: empty");
    view.keys.find((k) => k.key === "message_style")!.file_value = '"Short."';
  });

  it("shows the message_style example once: a paragraph, no placeholder", async () => {
    const table = await show();
    const field = within(rowOf(table, "message_style")).getByLabelText(`${keyLabel("message_style")}`) as HTMLTextAreaElement;
    expect(field.placeholder).toBe("");
    expect(document.body.textContent!.split("Short sentences. Plain words, no jargon. Lead with the decision.")).toHaveLength(2);
  });

  it("labels the per-project line: the global value when there is no override", async () => {
    const table = await show();
    const other = view.keys.find((k) => k.key === "max_diff_lines");
    expect(other).toBeUndefined();
    cleanup();
    view.keys.push(row("max_diff_lines", { project_settable: true }));
    const again = await show();
    expect(rowOf(again, "max_diff_lines").textContent).toContain("This project: uses the global value");
    view.keys.pop();
    expect(table).toBeTruthy();
  });

  it("hold_policy is a select (hold, start, wait) with the server mode's meaning in each label; wait adds minutes, starting at 120", async () => {
    const table = await show();
    const hold = rowOf(table, "hold_policy");
    const select = within(hold).getByRole("combobox", { name: `${keyLabel("hold_policy")}` });
    expect(optionsOf(select).map((o) => o.value)).toEqual(["hold", "start", "wait"]);
    expect(optionsOf(select).map((o) => o.textContent)).toEqual([
      "Wait for me to approve",
      "Start anyway",
      "Start after a delay",
    ]);
    expect(keyLabel("hold_policy")).toBe("When two tasks would edit the same files");
    // The chat command appears once, inside Details.
    expect(hold.textContent?.match(/\/approve/g)).toHaveLength(1);
    expect(hold.querySelector("details")?.textContent).toContain("From chat: /approve starts a paused task now.");
    expect(hold.querySelector("textarea")).toBeNull();
    expect(within(hold).queryByLabelText(`${keyLabel("hold_policy")} minutes`)).toBeNull();
    // start writes {"mode":"run"}.
    pick(select, "start");
    fireEvent.click(within(hold).getByRole("button", { name: `Save ${keyLabel("hold_policy")}` }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.parse(posts[0]!.init.body as string)).toEqual({ action: "set", key: "hold_policy", value: '{"mode":"run"}' });
    // wait shows minutes at 120 (the default hold limit) and writes run_after_minutes with them.
    pick(select, "wait");
    const minutes = within(hold).getByLabelText(`${keyLabel("hold_policy")} minutes`) as HTMLInputElement;
    expect(minutes.value).toBe("120");
    expect(within(hold).getByText("Wait this many minutes")).toBeTruthy();
    fireEvent.change(minutes, { target: { value: "5" } });
    fireEvent.click(within(hold).getByRole("button", { name: `Save ${keyLabel("hold_policy")}` }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(JSON.parse(posts[1]!.init.body as string)).toEqual({ action: "set", key: "hold_policy", value: '{"mode":"run_after_minutes","minutes":5}' });
  });

  it("permission_mode is a segmented control in Safety and approvals, tightest first; a press writes the mode", async () => {
    expect(GROUP_KEYS.safety).toContain("permission_mode");
    view.keys.push(row("permission_mode", { kind: "text", value: '"ask_irreversible"', source: "default", file_value: null, default_value: '"ask_irreversible"' }));
    afterEachReset = () => void view.keys.pop();
    const table = await show();
    const mode = rowOf(table, "permission_mode");
    expect(mode.textContent).toContain("When agents change things, ask me");
    const group = within(mode).getByRole("radiogroup", { name: keyLabel("permission_mode") });
    const segments = within(group).getAllByRole("radio");
    expect(segments.map((s) => s.textContent)).toEqual(["Every time", "Only if it can't be undone", "Never"]);
    expect(segments.map((s) => s.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    fireEvent.click(segments[0]!);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.parse(posts[0]!.init.body as string)).toEqual({ action: "set", key: "permission_mode", value: '"ask_all"' });
  });

  it("hold_policy shows a server refusal next to the field", async () => {
    answer = { status: 400, body: { ok: false, error: "minutes must be a positive integer" } };
    const table = await show();
    const hold = rowOf(table, "hold_policy");
    pick(within(hold).getByRole("combobox", { name: `${keyLabel("hold_policy")}` }), "wait");
    fireEvent.change(within(hold).getByLabelText(`${keyLabel("hold_policy")} minutes`), { target: { value: "0" } });
    fireEvent.click(within(hold).getByRole("button", { name: `Save ${keyLabel("hold_policy")}` }));
    expect((await within(hold).findByRole("alert")).textContent).toContain("minutes must be a positive integer");
  });

  it("in the card layout Value sits under Key and every other cell has its label", async () => {
    const wide = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    afterEachReset = () => Object.defineProperty(window, "innerWidth", { configurable: true, value: wide });
    await show().catch(() => undefined);
    const card = (await screen.findByRole("list", { name: "When something goes wrong" })).querySelector<HTMLElement>('li[data-key="max_loops"]')!;
    const [title, under, rest] = [...card.children] as HTMLElement[];
    expect(title!.textContent).toContain(keyLabel("max_loops"));
    expect(within(under!).getByLabelText(`${keyLabel("max_loops")}`)).not.toBeNull();
    // Details and Reset name themselves: no "Details" label beside the Details disclosure (it read "Details > Details").
    expect([...rest!.querySelectorAll("dt")].filter((d) => !d.closest("details")).map((d) => d.textContent)).toEqual([]);
    expect(within(rest!).getByText("Details", { selector: "summary span" })).not.toBeNull();
    expect(within(rest!).getByRole("button", { name: `Reset ${keyLabel("max_loops")}` })).not.toBeNull();
  });

  it("shows exactly three tabs, General selected by default, with Auto mode, Notices and Appearance and nothing from the other tabs", async () => {
    await show("");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["General", "Integrations", "Advanced"]);
    expect(selectedTab()).toBe("General");
    expect(regions()).toEqual(["Auto mode", "Appearance"]);
    expect(screen.queryByRole("region", { name: "Speed" })).toBeNull();
  });

  it("General's Appearance card holds the mode, the six theme chips with previews and the See-through panels switch", async () => {
    await show("");
    const card = screen.getByRole("region", { name: "Appearance" });
    expect(within(within(card).getByRole("radiogroup", { name: "Mode" })).getAllByRole("radio").map((r) => r.textContent)).toEqual(["System", "Light", "Dark"]);
    const chips = within(within(card).getByRole("group", { name: "Theme" })).getAllByRole("button");
    expect(chips.map((c) => c.textContent)).toEqual(["Gongbang", "Nord", "Rosé Pine", "Gruvbox", "High contrast", "Color-blind safe"]);
    expect(chips.map((c) => c.querySelector("[data-theme-preview]")?.getAttribute("data-theme-preview"))).toEqual(["gongbang", "nord", "rose-pine", "gruvbox", "high-contrast", "color-blind-safe"]);
    expect(chips.filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.textContent)).toEqual(["Gongbang"]);
    const seeThrough = within(card).getByRole("switch", { name: "See-through panels" });
    expect(seeThrough.getAttribute("aria-checked")).toBe("false");
    // The switch saves through appearance.write with the session's token.
    fireEvent.click(seeThrough);
    await waitFor(() => expect(posts.map((p) => [p.url, JSON.parse(String(p.init.body))])).toEqual([["/api/v1/appearance", { see_through: true }]]));
    expect(new Headers(posts[0]!.init.headers).get("x-csrf-token")).toBe("t");
    fireEvent.click(seeThrough);
    document.documentElement.removeAttribute("data-see-through");
  });

  it("each tab holds its sections: Integrations has Integrations, Calendar and Contexts; Advanced has the goal groups, then Where settings live with the file keys, PR-only keys, History, Commands and the changes not applied", async () => {
    view.ignored = [{ key: "max_loops", project: null, value: "9", reason: "above the config file's limit" }];
    await show("integrations");
    expect(selectedTab()).toBe("Integrations");
    await screen.findByRole("region", { name: "Calendar" });
    await screen.findByRole("region", { name: "Contexts" });
    expect(regions()).toEqual(["Calendar", "Contexts"]);
    cleanup();
    await show("advanced");
    expect(selectedTab()).toBe("Advanced");
    // The fixture has no Chat context key, so that group is left out.
    expect(regions()).toEqual(["Speed", "Cost", "Safety and approvals", "When something goes wrong", "Notices and schedule", "Internals", "Where settings live"]);
    const storage = screen.getByRole("region", { name: "Where settings live" });
    expect([...storage.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Project", "Change on a branch you merge", "Read only here", PR_ONLY, "History", "Commands from the page", "Changes not applied"]);
    view.ignored = [];
  });

  it("keeps Providers, Pending proposals and Standing approvals off every tab", async () => {
    for (const tab of ["general", "integrations", "advanced"]) {
      await show(tab);
      for (const gone of ["Providers", "Pending proposals", "Standing approvals", "Plugins page"]) expect(document.body.textContent, `${tab}: ${gone}`).not.toContain(gone);
      cleanup();
    }
  });

  it("choosing a tab shows its sections and writes it to the URL, and a reload on that URL opens it again", async () => {
    await show("");
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    await screen.findByRole("region", { name: "Speed" });
    expect(location.search).toBe("?tab=advanced");
    expect(selectedTab()).toBe("Advanced");
    fireEvent.click(screen.getByRole("tab", { name: "Integrations" }));
    expect(location.search).toBe("?tab=integrations");
    expect(screen.queryByRole("region", { name: "Speed" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(regions()).toEqual(["Auto mode", "Appearance"]);
    // A reload: a fresh page on the URL as it stands.
    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    cleanup();
    await show(null);
    expect(selectedTab()).toBe("Advanced");
    expect(screen.getByRole("region", { name: "Speed" })).not.toBeNull();
  });

  it("a tab name the page does not know opens General", async () => {
    await show("nonsense");
    expect(selectedTab()).toBe("General");
  });

  it("the page names no CLI command in its intro or its PR-only text", async () => {
    await show();
    expect(document.body.textContent).not.toContain("factory settings");
    expect(screen.getByRole("region", { name: "Where settings live" }).textContent).toContain("after the same checks the command line runs");
  });

  // The owner could not tell when to change a key (2026-12-05): a key with no "when" line shows only what it is.
  it("every settable key has a human label, a description and a when-to-change hint in the catalog", () => {
    for (const key of SETTABLE_KEYS) {
      expect(en[`key.${key}.label` as MessageKey], key).toBeTruthy();
      expect(en[`key.${key}.help` as MessageKey], key).toBeTruthy();
      expect(en[`key.${key}.when` as MessageKey], key).toBeTruthy();
    }
  });

  it("each row shows its hint under the description and its built-in default near the field, in words", async () => {
    const table = await show();
    for (const k of view.keys) expect(rowOf(table, k.key).querySelector("[data-when]")!.textContent, k.key).toBe(keyWhen(k.key));
    const defaultOf = (key: string) => rowOf(table, key).querySelector("[data-default]")?.textContent ?? null;
    expect(defaultOf("tick_ms")).toBe("Default: 2s");
    expect(defaultOf("max_loops")).toBe("Default: 3");
    expect(defaultOf("auto_grant_test_paths")).toBe("Default: on");
    expect(defaultOf("intake_label")).toBe("Default: none");
    expect(defaultOf("message_style")).toBe("Default: empty");
    expect(defaultOf("test_globs")).toBe("Default: tests/**");
    // An object default is read under Details, never as JSON beside the field.
    expect(defaultOf("hold_policy")).toBeNull();
  });

  it("no row shows a raw key name as its primary text: the label is, and the key sits behind Details with Source, File value and Applies at", async () => {
    const table = await show();
    for (const k of view.keys) {
      const r = rowOf(table, k.key);
      const first = r.querySelector("td")!;
      expect(first.querySelector("span")!.textContent, k.key).toBe(keyLabel(k.key));
      const details = r.querySelector("details[data-details]")!;
      expect(details.querySelector("summary")!.textContent).toBe("Details");
      expect([...details.querySelectorAll(":scope > div > dl > dt")].map((d) => d.textContent)).toEqual(["Key name", "Source", "File value", "Applies at"]);
      expect(details.querySelector("dd")!.textContent).toBe(k.key);
      // Outside Details the key name appears nowhere in the row.
      const bare = [...r.querySelectorAll("*")].filter((e) => !e.closest("details[data-details]") && e.children.length === 0 && e.textContent === k.key);
      expect(bare, k.key).toHaveLength(0);
    }
    // The three keys the owner named read as words, not as keys.
    for (const [key, label] of [["max_attempts", "Attempts per item"], ["standing_approvals.threshold", "Standing approval threshold"], ["repo.install_command", "Install command"]] as const) {
      expect(keyLabel(key)).toBe(label);
    }
  });

  it("the Save and Reset buttons name the human label, never the raw key", async () => {
    const table = await show();
    const loops = rowOf(table, "max_loops");
    expect(within(loops).getByRole("button", { name: "Save Review rounds" })).not.toBeNull();
    expect(within(loops).getByRole("button", { name: "Reset Review rounds" })).not.toBeNull();
    for (const b of document.querySelectorAll("button")) expect(b.getAttribute("aria-label") ?? "", b.outerHTML).not.toMatch(/(Save|Reset) [a-z]+[._][a-z_.]+/);
    const att = rowOf(table, "max_attempts");
    expect(within(att).getByRole("button", { name: "Reset Attempts per item for o/r" })).not.toBeNull();
  });
});

describe("Settings page: the typed form of the file-only keys (design 08-settings)", () => {
  async function form() {
    await show();
    return document.querySelector<HTMLElement>("[data-file-keys]")!;
  }
  const keyOf = (section: HTMLElement, key: string) => section.querySelector<HTMLElement>(`tr[data-file-key="${key}"]`)!;
  const sent = (n: number) => JSON.parse(posts[n]!.init.body as string) as { action: string; key: string; value: string; confirm: boolean };
  /** Save opens the confirm Dialog; this presses its confirm. */
  const confirm = async () => {
    const dialog = document.querySelector<HTMLElement>("dialog[data-dialog]")!;
    expect(dialog).not.toBeNull();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Put on a branch" })));
  };
  const filedAnswer = () => {
    answer = { status: 200, body: { ok: true, lines: ["filed"], item: "wi_9", branch: "factory/wi_9" } };
  };

  it("use=runner:fake (the Plugins page's Models menu) opens the runner row's confirm with fake picked, writes plugins.runner only, and leaves the address", async () => {
    filedAnswer();
    history.replaceState(null, "", "/app/settings?tab=advanced&use=runner%3Afake");
    await show(null);
    const dialog = await waitFor(() => document.querySelector<HTMLElement>("dialog[data-dialog]")!);
    expect(dialog.querySelector("[data-new-value]")!.textContent).toContain('"runner": "fake"');
    expect(location.search).toBe("?tab=advanced");
    await confirm();
    expect(sent(0)).toMatchObject({ action: "edit-file", key: "plugins" });
    expect(JSON.parse(sent(0).value)).toEqual({ secrets: "env-file", runner: "fake", source: ["local", "slack"] });
  });

  it("use= naming a plugin the kind does not register opens nothing", async () => {
    history.replaceState(null, "", "/app/settings?tab=advanced&use=runner%3Anope");
    await show(null);
    expect(document.querySelector("dialog[data-dialog]")).toBeNull();
  });

  it("names each file key and read-only key by its label, with the key name behind Details, and Save names the label", async () => {
    const section = await form();
    for (const { key } of view.file_keys!.editable.filter((e) => e.key !== "plugins")) {
      const li = keyOf(section, key);
      expect(en[`key.${key}.label` as MessageKey], key).toBeTruthy();
      expect(li.querySelector("td span")!.textContent, key).toBe(keyLabel(key));
      expect(within(li).getByRole("button", { name: `Save ${keyLabel(key)}` })).not.toBeNull();
      expect(li.querySelector("details dd")!.textContent).toBe(key);
    }
    expect(within(keyOf(section, "repo.install_command")).getByRole("button", { name: "Save Install command" })).not.toBeNull();
    for (const { key } of view.file_keys!.read_only) {
      expect(en[`key.${key}.label` as MessageKey], key).toBeTruthy();
      expect(section.querySelector(`tr[data-read-only="${key}"] span`)!.textContent).toBe(keyLabel(key));
    }
    for (const key of PR_ONLY_KEYS) expect(en[`key.${key}.label` as MessageKey], key).toBeTruthy();
  });

  it("has a typed control for every file-only key the page edits", async () => {
    const section = await form();
    const rows = [...section.querySelectorAll<HTMLElement>("tr[data-file-key]")].map((r) => r.getAttribute("data-file-key"));
    // `plugins` is one row per plugin kind.
    expect(rows).toEqual(view.file_keys!.editable.flatMap((e) => (e.key === "plugins" ? view.file_keys!.plugins.map((p) => `plugins.${p.kind}`) : [e.key])));
    for (const li of section.querySelectorAll<HTMLElement>("tr[data-file-key]")) {
      expect(within(li).getAllByRole("button", { name: /^Save / }), li.getAttribute("data-file-key")!).toHaveLength(1);
    }
    // Text fields per model class; a class select per model_by role and tier, a switch for retry_up.
    expect((within(keyOf(section, "models")).getByLabelText(`${keyLabel("models")} strong`) as HTMLInputElement).value).toBe("opus");
    const triage = within(keyOf(section, "model_by")).getByRole("combobox", { name: `${keyLabel("model_by")} triage` });
    expect(optionsOf(triage).map((o) => o.value)).toEqual(["cheap", "standard", "strong"]);
    expect(within(keyOf(section, "model_by")).getByRole<HTMLButtonElement>("combobox", { name: `${keyLabel("model_by")} implement 1` }).value).toBe("standard");
    expect(within(keyOf(section, "model_by")).getByRole("switch", { name: `${keyLabel("model_by")} retry_up` }).getAttribute("aria-checked")).toBe("true");
    // slack: a list editor of channels and a text field per optional member.
    expect((within(keyOf(section, "slack")).getByLabelText(`${keyLabel("slack")} channels 1`) as HTMLInputElement).value).toBe("C1");
    expect((within(keyOf(section, "slack")).getByLabelText(`${keyLabel("slack")} dashboard_url`) as HTMLInputElement).value).toBe("");
    // The repo commands: one line of arguments each, a quoted argument where it holds a space; check_commands a list of them.
    expect((within(keyOf(section, "repo.install_command")).getByLabelText(`${keyLabel("repo.install_command")}`) as HTMLInputElement).value).toBe("npm ci");
    expect((within(keyOf(section, "repo.test_command")).getByLabelText(`${keyLabel("repo.test_command")}`) as HTMLInputElement).value).toBe('sh -c "npm test"');
    expect((within(keyOf(section, "repo.check_commands")).getByLabelText(`${keyLabel("repo.check_commands")} 1`) as HTMLInputElement).value).toBe("npm run typecheck");
    expect((within(keyOf(section, "repo.path")).getByLabelText(`${keyLabel("repo.path")}`) as HTMLInputElement).value).toBe(".");
    // toolchain: env as KEY=VALUE lines, warm_command as arguments.
    expect((within(keyOf(section, "toolchain")).getByLabelText(`${keyLabel("toolchain")} env 1`) as HTMLInputElement).value).toBe("CI=1");
    expect((within(keyOf(section, "toolchain")).getByLabelText(`${keyLabel("toolchain")} warm_command`) as HTMLInputElement).value).toBe("npm ci");
    // dials, floors and permissions: typed inputs per member.
    expect((within(keyOf(section, "dials")).getByLabelText(`${keyLabel("dials")} spec_gate_min_tier`) as HTMLInputElement).type).toBe("number");
    expect((within(keyOf(section, "floors")).getByLabelText(`${keyLabel("floors")} 1 prefix`) as HTMLInputElement).value).toBe("prompts/");
    expect((within(keyOf(section, "floors")).getByLabelText(`${keyLabel("floors")} 1 tier`) as HTMLInputElement).value).toBe("3");
    expect((within(keyOf(section, "permissions")).getByLabelText(`${keyLabel("permissions")} grants 1`) as HTMLInputElement).value).toBe("static");
    expect(within(keyOf(section, "permissions")).getByLabelText(`${keyLabel("permissions")} static`).tagName).toBe("TEXTAREA");
    // The path lists: list editors, nested for path_companions.
    expect((within(keyOf(section, "hotspot_paths")).getByLabelText(`${keyLabel("hotspot_paths")} 1`) as HTMLInputElement).value).toBe("src/core/");
    expect(within(keyOf(section, "mechanical_paths")).getByRole("button", { name: `Add to ${keyLabel("mechanical_paths")}` })).not.toBeNull();
    expect((within(keyOf(section, "path_companions")).getByLabelText(`${keyLabel("path_companions")} 1 also 1`) as HTMLInputElement).value).toBe("docs/design/");
  });

  const PLAIN: Record<string, string> = { secrets: "Secret store", runner: "Agent runner", source: "Sources", capability: "Capability search" };

  it("each plugin kind is its own row with a plain name; its select lists only its registered names and no option turns a guard off", async () => {
    const section = await form();
    for (const p of view.file_keys!.plugins.filter((x) => x.kind !== "source")) {
      const row = keyOf(section, `plugins.${p.kind}`);
      const select = within(row).getByRole<HTMLButtonElement>("combobox", { name: PLAIN[p.kind]! });
      expect(optionsOf(select).filter((o) => !o.disabled).map((o) => o.value), p.kind).toEqual(p.names);
      // The file's choice; an interface the file leaves out shows the plugin in force and writes nothing until picked.
      if (p.kind === "capability") {
        expect(select.value).toBe("");
        expect(select.textContent).toBe("default: bm25");
      } else expect(select.value, p.kind).toBe(p.selected);
    }
    const secrets = within(keyOf(section, "plugins.secrets")).getByRole("combobox", { name: "Secret store" });
    expect(optionsOf(secrets).map((o) => o.value)).not.toContain("none");
    // An interface the file lists several of is one Sources row: a select per source with its Remove, and Add below.
    const sources = keyOf(section, "plugins.source");
    expect(within(sources).getByRole<HTMLButtonElement>("combobox", { name: "Sources 2" }).value).toBe("slack");
    expect(within(sources).getByRole("button", { name: "Remove Sources 2" })).not.toBeNull();
    expect(within(sources).getByRole("button", { name: "Add to Sources" })).not.toBeNull();
  });

  it("every row of the section is the shared settings row; no code name shows outside Details", async () => {
    const section = await form();
    const rows = [...section.querySelectorAll<HTMLElement>("tr")].filter((r) => r.querySelector("td"));
    expect(rows.length).toBeGreaterThan(0);
    const named = [...section.querySelectorAll("tr[data-file-key], tr[data-read-only]")];
    expect(rows).toHaveLength(named.length);
    for (const row of rows) {
      expect(row.hasAttribute("data-setting-row")).toBe(true);
      // Details holds the key name; the row's name and description sit outside it.
      const key = (row.getAttribute("data-file-key") ?? row.getAttribute("data-read-only"))!;
      expect(row.querySelector("details dd")!.textContent).toBe(key);
      const outside = row.cloneNode(true) as HTMLElement;
      outside.querySelector("details")!.remove();
      expect(outside.textContent, key).not.toMatch(/\((broker|secrets|runner|source),? ?(guard)?\)|ToolBroker|SecretStore|AgentRunner|SourceAdapter/);
    }
    // A guard plugin's Details also says "guard"; another plugin's does not.
    expect(keyOf(section, "plugins.secrets").querySelector("details")!.textContent).toContain("guard");
    expect(keyOf(section, "plugins.runner").querySelector("details")!.textContent).not.toContain("guard");
    // The read-only keys' reason sits under the name as the description.
    expect(section.querySelector('tr[data-read-only="env"] p')!.textContent).toContain("locally or in the cloud");
    // Both sub-sections are h3s in the one sub-group style, under Where settings live's h2.
    for (const name of ["Change on a branch you merge", "Read only here"]) expect(screen.getByRole("heading", { level: 3, name }).className).toContain("text-xs font-medium text-text-2");
    expect(screen.getByRole("heading", { level: 2, name: "Where settings live" }).className).toContain("text-balance text-base font-semibold");
  });

  it("Save sends edit-file through the writer, then shows the branch and a Merge button that merges the item locally", async () => {
    filedAnswer();
    const section = await form();
    const hot = keyOf(section, "hotspot_paths");
    fireEvent.click(within(hot).getByRole("button", { name: `Add to ${keyLabel("hotspot_paths")}` }));
    fireEvent.change(within(hot).getByLabelText(`${keyLabel("hotspot_paths")} 2`), { target: { value: "src/ui/" } });
    await act(async () => fireEvent.click(within(hot).getByRole("button", { name: `Save ${keyLabel("hotspot_paths")}` })));
    expect(posts).toHaveLength(0);
    await confirm();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe("/api/v1/settings");
    expect(sent(0)).toEqual({ action: "edit-file", key: "hotspot_paths", value: '["src/core/","src/ui/"]', confirm: false });
    const filed = hot.querySelector<HTMLElement>('[data-filed="wi_9"]')!;
    expect(filed.textContent).toContain("factory/wi_9");
    const merge = await within(filed).findByRole("button", { name: "Merge" });
    await waitFor(() => expect((merge as HTMLButtonElement).disabled).toBe(false));
    await act(async () => fireEvent.click(merge));
    expect(posts[1]!.url).toBe("/api/v1/items/wi_9/commands");
    expect(JSON.parse(posts[1]!.init.body as string)).toEqual({ command: "merge" });
    // A Remove takes an entry out; a command line goes back as its arguments; a text member left empty is left out.
    fireEvent.click(within(hot).getByRole("button", { name: `Remove ${keyLabel("hotspot_paths")} 1` }));
    await act(async () => fireEvent.click(within(hot).getByRole("button", { name: `Save ${keyLabel("hotspot_paths")}` })));
    await confirm();
    expect(sent(2).value).toBe("[]");
    const test = keyOf(section, "repo.test_command");
    fireEvent.change(within(test).getByLabelText(`${keyLabel("repo.test_command")}`), { target: { value: 'sh -c "npm run check"' } });
    await act(async () => fireEvent.click(within(test).getByRole("button", { name: `Save ${keyLabel("repo.test_command")}` })));
    await confirm();
    expect(JSON.parse(sent(3).value)).toEqual(["sh", "-c", "npm run check"]);
    const slack = keyOf(section, "slack");
    fireEvent.change(within(slack).getByLabelText(`${keyLabel("slack")} channels 1`), { target: { value: "C2" } });
    await act(async () => fireEvent.click(within(slack).getByRole("button", { name: `Save ${keyLabel("slack")}` })));
    await confirm();
    expect(JSON.parse(sent(4).value)).toEqual({ channels: ["C2"] });
    // A non-guard plugin change writes the whole plugins object, the file's other members kept, without the confirm flag.
    const runner = keyOf(section, "plugins.runner");
    pick(within(runner).getByRole("combobox", { name: "Agent runner" }), "fake");
    await act(async () => fireEvent.click(within(runner).getByRole("button", { name: "Save Agent runner" })));
    await confirm();
    expect(sent(5)).toMatchObject({ key: "plugins", confirm: false });
    expect(JSON.parse(sent(5).value)).toEqual({ secrets: "env-file", runner: "fake", source: ["local", "slack"] });
  });

  it("a guard, floor, permission or dial opens the danger Dialog: Cancel sends no write request, Confirm sends the confirm flag", async () => {
    filedAnswer();
    const section = await form();
    const change: [string, () => void][] = [
      ["plugins.secrets", () => pick(within(keyOf(section, "plugins.secrets")).getByRole("combobox", { name: "Secret store" }), "keychain")],
      ["floors", () => fireEvent.change(within(keyOf(section, "floors")).getByLabelText(`${keyLabel("floors")} 1 tier`), { target: { value: "2" } })],
      ["permissions", () => fireEvent.click(within(keyOf(section, "permissions")).getByRole("button", { name: `Remove ${keyLabel("permissions")} grants 1` }))],
      ["dials", () => fireEvent.change(within(keyOf(section, "dials")).getByLabelText(`${keyLabel("dials")} auto_merge_max_tier`), { target: { value: "2" } })],
    ];
    for (const [key, edit] of change) {
      const label = key === "plugins.secrets" ? "Secret store" : keyLabel(key);
      edit();
      await act(async () => fireEvent.click(within(keyOf(section, key)).getByRole("button", { name: `Save ${label}` })));
      const dialog = document.querySelector<HTMLElement>("dialog[data-dialog]")!;
      expect(dialog, key).not.toBeNull();
      expect(dialog.textContent).toContain(`Change ${label}?`);
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
      expect(document.querySelector("dialog[data-dialog]"), key).toBeNull();
      expect(posts, key).toHaveLength(0);
    }
    // Confirm sends the write with the confirm flag.
    await act(async () => fireEvent.click(within(keyOf(section, "floors")).getByRole("button", { name: `Save ${keyLabel("floors")}` })));
    const dialog = document.querySelector<HTMLElement>("dialog[data-dialog]")!;
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Put on a branch" })));
    expect(posts).toHaveLength(1);
    expect(sent(0)).toEqual({ action: "edit-file", key: "floors", value: '[{"prefix":"prompts/","tier":2}]', confirm: true });
    expect(document.querySelector("dialog[data-dialog]")).toBeNull();
  });

  it("each read-only key shows its value and its reason, with no control and no file path", async () => {
    const section = await form();
    for (const { key, value } of view.file_keys!.read_only) {
      const li = section.querySelector<HTMLElement>(`tr[data-read-only="${key}"]`)!;
      expect(li, key).not.toBeNull();
      expect(li.textContent).toContain(value ?? "not set");
      expect(li.textContent).not.toContain("factory.config.json");
      expect(li.querySelectorAll("input, button, textarea, select, [role=switch]"), key).toHaveLength(0);
      expect(section.querySelector(`tr[data-file-key="${key}"]`), key).toBeNull();
    }
  });

  it("shows no typed form when the server has no file writer", async () => {
    const saved = view.file_keys;
    view.file_keys = null;
    afterEachReset = () => (view.file_keys = saved ?? null);
    await show();
    expect(document.querySelector("[data-file-keys]")).toBeNull();
    // Without the form every PR-only key stays in the table.
    expect(screen.getByRole("table", { name: PR_ONLY }).querySelector('tr[data-key="plugins"]')).not.toBeNull();
  });
});

describe("Settings page: Mode lines, grouped Advanced keys and plain timing (design 09-dashboard-settings)", () => {
  // By goal (owner request 2026-12-05, "I don't know what they even mean and how to configure them"): Speed leads.
  it("each settable key is in exactly one group, and the groups run Speed, Cost, Safety and approvals, When something goes wrong, Notices and schedule, Chat context and My day, Internals", () => {
    expect(ADVANCED_GROUPS.map((g) => en[g.title])).toEqual(["Speed", "Cost", "Safety and approvals", "When something goes wrong", "Notices and schedule", "Chat context and My day", "Internals"]);
    expect(GROUP_KEYS.speed[0]).toBe("workers");
    for (const key of SETTABLE_KEYS) {
      const groups = ADVANCED_GROUPS.filter((g) => GROUP_KEYS[g.id].includes(key)).map((g) => g.id);
      expect(groups, key).toHaveLength(1);
    }
    for (const g of ADVANCED_GROUPS) for (const key of GROUP_KEYS[g.id]) expect(SETTABLE_KEYS as readonly string[], key).toContain(key);
    for (const key of ["lease_ms", "heartbeat_ms", "tick_ms", "poll_interval_ms", "probe_interval_ms", "hotspot_weight", "mechanical_weight", "max_coordination_cost"]) expect(GROUP_KEYS.internals).toContain(key);
  });

  it("the Advanced tab draws a Card per group in order, each with its intro, and Internals' table collapsed", async () => {
    const column = await show();
    const groups = [...column.querySelectorAll<HTMLElement>("[data-group]")];
    expect(groups.map((g) => g.getAttribute("data-group"))).toEqual(["speed", "cost", "safety", "recovery", "notices", "internals"]); // the fixture has no Chat context key
    for (const g of groups) {
      const def = ADVANCED_GROUPS.find((x) => x.id === g.getAttribute("data-group"))!;
      expect(g.closest("section")!.getAttribute("aria-label")).toBe(en[def.title]);
      expect(g.querySelector("p")!.textContent).toBe(en[def.intro]);
    }
    const internals = document.querySelector<HTMLDetailsElement>("details[data-internals]")!;
    expect(internals.querySelector("summary")!.textContent).toBe("Show 1 internal settings");
    expect(internals.open).toBe(false);
    expect(internals.querySelector('tr[data-key="tick_ms"]')).not.toBeNull();
    // Each key sits in its own group's table.
    expect(rowOf(column, "max_attempts").closest("[data-group]")!.getAttribute("data-group")).toBe("recovery");
    expect(rowOf(column, "models").closest("[data-group]")!.getAttribute("data-group")).toBe("cost");
  });

  it("orders the keys in a group by GROUP_KEYS, not by the server's order", async () => {
    await show();
    const keys = settableRows().map((r) => r.getAttribute("data-key")!);
    for (const g of ADVANCED_GROUPS) {
      const listed = GROUP_KEYS[g.id].filter((k) => keys.includes(k));
      expect(keys.filter((k) => GROUP_KEYS[g.id].includes(k)), g.id).toEqual(listed);
    }
  });

  it("search keeps the keys whose name, label, help or hint matches, Internals too, and says when none matches", async () => {
    await show();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    // The search is a page filter: in the PageToolbar's second row, not inside a group's card.
    expect(search.closest("[data-page-toolbar]")).not.toBeNull();
    expect(search.closest("section")).toBeNull();
    fireEvent.change(search, { target: { value: "TICK_MS" } });
    // The settable keys only: the file keys and PR-only tables under Where settings live are not searched.
    const shownKeys = () => settableRows().map((r) => r.getAttribute("data-key"));
    // An Internals key matched by its name shows in an open table, with no collapsed Disclosure.
    expect(shownKeys()).toEqual(["tick_ms"]);
    expect(document.querySelector("details[data-internals]")).toBeNull();
    expect(regions()[0]).toBe("Internals");
    // A key matched by its label, and one by its hint.
    fireEvent.change(search, { target: { value: keyLabel("max_loops").toUpperCase() } });
    expect(shownKeys()).toContain("max_loops");
    fireEvent.change(search, { target: { value: keyWhen("workers").slice(0, 30) } });
    expect(shownKeys()).toContain("workers");
    fireEvent.change(search, { target: { value: "no such setting zz" } });
    expect(shownKeys()).toEqual([]);
    expect(document.querySelector("[data-no-match]")!.textContent).toBe("No setting matches \u201cno such setting zz\u201d.");
    // Clearing it brings every key back, Internals collapsed again.
    fireEvent.change(search, { target: { value: "" } });
    expect(shownKeys().sort()).toEqual(view.keys.map((k) => k.key).sort());
    expect(document.querySelector<HTMLDetailsElement>("details[data-internals]")!.open).toBe(false);
  });

  it("Where settings live starts collapsed, and opens for a #page-commands link or a Plugins page use= link", async () => {
    await show();
    const storage = () => document.querySelector<HTMLDetailsElement>("details[data-storage]")!;
    expect(storage().open).toBe(false);
    cleanup();
    // The item page's link names no tab: it opens Advanced, with the block open (and scrolls to it; jsdom has no scrolling).
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    afterEachReset = () => void delete (Element.prototype as Partial<Element>).scrollIntoView;
    history.replaceState(null, "", "/app/settings#page-commands");
    await show(null);
    expect(selectedTab()).toBe("Advanced");
    expect(storage().open).toBe(true);
    expect(storage().querySelector("#page-commands")).not.toBeNull();
    expect(scroll).toHaveBeenCalled();
    cleanup();
    history.replaceState(null, "", "/app/settings?tab=advanced&use=runner%3Afake");
    await show(null);
    expect(storage().open).toBe(true);
  });

  it("worker_kinds shows its steps in words, and its Edit Dialog has a checkbox per known step; Save sends the checked ones in order", async () => {
    const all = ["triage", "review", "merge-check", "update", "restart", "improve", "implement", "resolve", "screenshot", "judge", "routine"];
    view.keys.push(row("worker_kinds", { kind: "list", value: JSON.stringify(["triage", "review"]), default_value: JSON.stringify(all), file_value: null, source: "override" }));
    afterEachReset = () => void view.keys.pop();
    const table = await show();
    const kinds = rowOf(table, "worker_kinds");
    expect([...kinds.querySelectorAll("[data-chips] li")].map((li) => li.textContent)).toEqual(["Planning", "Review"]);
    // Outside Details the steps read as words, never as run kind names.
    expect(kinds.querySelectorAll("td")[1]!.textContent).not.toMatch(/merge-check|triage/);
    fireEvent.click(within(kinds).getByRole("button", { name: `Edit ${keyLabel("worker_kinds")}` }));
    const dialog = document.querySelector<HTMLElement>("dialog[data-dialog]")!;
    const boxes = within(dialog).getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes).toHaveLength(all.length);
    expect(boxes.filter((b) => b.checked).map((b) => b.closest("label")!.textContent)).toEqual(["Planning", "Review"]);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Building" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Planning" }));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Save" })));
    expect(JSON.parse(posts[0]!.init.body as string)).toEqual({ action: "set", key: "worker_kinds", value: '["review","implement"]' });
  });

  it("Details says when a change applies in one of three phrases", async () => {
    await show();
    expect(appliesKey("the next run that starts")).toBe("settings.appliesTask");
    expect(appliesKey("the next claim or lease renewal")).toBe("settings.appliesTask");
    expect(appliesKey("the controller's next decision")).toBe("settings.appliesMinute");
    expect(appliesKey("the next load of the Tasks page")).toBe("settings.appliesNow");
    const phrases = ["Applies right away", "to the next task", "within a minute"];
    for (const k of view.keys) expect(phrases, k.key).toContain(rowOf(document.body, k.key).querySelector("details[data-details] dl")!.lastElementChild!.textContent);
  });

  it("the model row shows the planning and building classes, read from the value", async () => {
    // The default model_by: planning cheap, building standard, strong from the 3rd try.
    const byDefault = '{"triage":"cheap","implement":{"1":"standard","2":"standard","3":"strong","4":"strong","5":"strong"},"review":"standard","retry_up":true}';
    expect(modelSummary(byDefault)).toBe("Planning: cheap · Building: standard, strong from the 3rd try");
    expect(modelSummary('{"triage":"cheap","implement":{"1":"standard"}}')).toBe("Planning: cheap · Building: standard");
    expect(modelSummary("not json")).toBeNull();
    const table = await show();
    expect(rowOf(table, "model_by").querySelector("[data-model-summary]")!.textContent).toBe("Planning: cheap · Building: standard, strong from the 4th try");
  });

  it("General shows Auto mode once, with what off means beside it, and the tier control with each level explained; Advanced links there", async () => {
    view.keys.push(
      row("mode", { kind: "mode", value: '"manual"', project_settable: true, projects: [{ project: "github.com/o/r", value: '"manual"', source: "override" }] }),
      row("auto_merge_max_tier", { value: "1" }),
    );
    afterEachReset = () => void view.keys.splice(-2);
    await show("general");
    const card = screen.getByRole("region", { name: "Auto mode" });
    // The card title names the switch: no second "Mode" label.
    expect(within(card).queryByText("Mode", { exact: true })).toBeNull();
    expect(screen.getAllByRole("switch", { name: "Auto mode" })).toHaveLength(1);
    expect(within(card).getByRole("switch", { name: "Auto mode" }).parentElement!.textContent).toBe("Off: you approve every plan and every merge");
    expect(card.textContent).toContain("It switches itself off if the checks on your main branch fail, the factory keeps restarting, or an item reaches its spending limit.");
    expect(document.body.textContent).toContain("Merge on its own up to risk level…");
    const group = screen.getByRole("radiogroup", { name: /risk level/i });
    const radios = [...group.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios.map((r) => r.parentElement?.textContent)).toEqual(["None", "Docs and tests only", "A small local code change", "Core logic, config, prompts or gates"]);
    expect(radios.map((r) => r.checked)).toEqual([false, true, false, false]);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(screen.queryByRole("spinbutton", { name: /risk level/i })).toBeNull();
    expect(document.querySelector("[data-tier-levels]")).toBeNull();
    expect(document.body.textContent).toContain("Changes that touch protected areas always wait for you.");
    expect(document.body.textContent).not.toMatch(/red main|crash loop|gate list|risk level 4/i);
    cleanup();
    const table = await show("advanced");
    expect(screen.queryAllByRole("switch", { name: /auto mode/i })).toHaveLength(0);
    for (const key of ["mode", "auto_merge_max_tier"]) {
      const cell = rowOf(table, key);
      expect(within(cell).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["Set on General", "/app/settings?tab=general#mode"]]);
      expect(cell.querySelector("input, button[role=switch], [role=radiogroup]")).toBeNull();
    }
  });

  it("the extra pages line reads More pages", async () => {
    await show();
    expect(document.body.textContent).toContain("More pages");
    expect(document.body.textContent).not.toContain("Pages not in the sidebar");
  });

  it("an integration on from the config file is a read-only switch in the on colour, with a lock and a description; one on from the dashboard is the same colour", async () => {
    view.keys.push(row("integrations", { kind: "json", value: '{"eval_source":"agents-home"}', source: "override" }));
    view.integrations = [
      { kind: "tacit", interface: "TacitLedger", plugin: "agents-home", source: "config", configured: "agents-home" },
      { kind: "eval_source", interface: "SkillEvalSource", plugin: "agents-home", source: "setting", configured: "none" },
    ];
    try {
      await show("integrations");
      const config = await screen.findByRole("switch", { name: "Integration: TacitLedger" });
      const dashboard = screen.getByRole("switch", { name: "Integration: SkillEvalSource" });
      const track = (el: HTMLElement) => (el.firstElementChild as HTMLElement).className;
      expect(track(config)).toContain("bg-text-1");
      expect(track(config)).toBe(track(dashboard));
      expect(config.className).not.toContain("opacity-50");
      expect(dashboard.className).toContain("disabled:opacity-50");
      expect(config.getAttribute("aria-readonly")).toBe("true");
      expect((config as HTMLButtonElement).disabled).toBe(false);
      const rowOf = (kind: string) => document.querySelector(`[data-integration="${kind}"]`) as HTMLElement;
      expect(within(rowOf("tacit")).getByTestId("integration-lock").getAttribute("aria-hidden")).toBe("true");
      expect(within(rowOf("eval_source")).queryByTestId("integration-lock")).toBeNull();
      expect(rowOf("tacit").textContent).toContain("Set in the config file; change it there");
      const described = document.getElementById(config.getAttribute("aria-describedby") ?? "");
      expect(described?.textContent).toContain("Set in the config file; change it there");
      expect(described?.textContent).toContain("plugins.tacit");
      expect(dashboard.getAttribute("aria-describedby")).toBeNull();
      fireEvent.focus(config);
      expect(screen.getByRole("tooltip").textContent).toContain("plugins.tacit");
      fireEvent.click(config);
      expect(posts).toEqual([]);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      view.keys.pop();
      delete view.integrations;
    }
  });
});

describe("Settings → Contexts", () => {
  const section = () => screen.findByRole("region", { name: "Contexts" });

  it("lists each context with its path and a Checkbox for enabled; Add context is the page's one primary Button", async () => {
    await show("integrations");
    const s = await section();
    const notes = within(s).getByRole("checkbox", { name: /notes/ }), wiki = within(s).getByRole("checkbox", { name: /wiki/ });
    expect((notes as HTMLInputElement).checked).toBe(true);
    expect((wiki as HTMLInputElement).checked).toBe(false);
    expect(s.textContent).toContain("/home/o/notes");
    expect(s.textContent).toContain("/home/o/wiki");
    const primary = [...document.querySelectorAll("button")].filter((b) => b.className.includes("bg-accent text-on-solid"));
    expect(primary.map((b) => b.textContent)).toEqual(["Add context"]);
  });

  it("the Checkbox posts the whole list to contexts.set with the enabled field changed", async () => {
    await show("integrations");
    answer = { status: 200, body: { ...CONTEXTS, contexts: CONTEXTS.contexts.map((c) => ({ ...c, enabled: true, on: true })) } };
    fireEvent.click(within(await section()).getByRole("checkbox", { name: /wiki/ }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0]!.url).toBe("/api/v1/contexts");
    expect(JSON.parse(String(posts[0]!.init.body))).toEqual({ contexts: [{ name: "notes", path: "/home/o/notes", enabled: true }, { name: "wiki", path: "/home/o/wiki", enabled: true }] });
  });

  it("Remove sits in the row's OverflowMenu and posts the list without that row", async () => {
    await show("integrations");
    answer = { status: 200, body: { ...CONTEXTS, contexts: CONTEXTS.contexts.slice(0, 1) } };
    const s = await section();
    const row = s.querySelector<HTMLElement>('[data-context="wiki"]')!;
    fireEvent.click(within(row).getByRole("button", { name: "More for wiki" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(JSON.parse(String(posts[0]!.init.body))).toEqual({ contexts: [{ name: "notes", path: "/home/o/notes", enabled: true }] });
  });

  it("Add context opens a Dialog; a refusal stays in it and nothing else changes", async () => {
    await show("integrations");
    fireEvent.click(within(await section()).getByRole("button", { name: "Add context" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "kb" } });
    fireEvent.change(within(dialog).getByLabelText(/Folder/), { target: { value: "~/kb" } });
    answer = { status: 400, body: { error: 'Nothing was saved: contexts[2] "kb" (~/kb) does not exist.' } };
    fireEvent.click(within(dialog).getByRole("button", { name: "Add context" }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(JSON.parse(String(posts[0]!.init.body)).contexts.at(-1)).toEqual({ name: "kb", path: "~/kb", enabled: true });
    expect(await within(dialog).findByText(/does not exist/)).toBeTruthy();
  });

  describe("Choose folder… in the macOS app", () => {
    type Bridge = { gongbang?: { chooseFolder(): Promise<string | null> } };
    const host = window as unknown as Bridge;
    afterEach(() => void delete host.gongbang);
    const openDialog = async () => {
      await show("integrations");
      fireEvent.click(within(await section()).getByRole("button", { name: "Add context" }));
      return screen.findByRole("dialog");
    };

    it("a plain browser tab has no bridge: no Choose folder…, and the typed Folder field works as before", async () => {
      const dialog = await openDialog();
      expect(within(dialog).queryByRole("button", { name: "Choose folder…" })).toBeNull();
      fireEvent.change(within(dialog).getByLabelText(/Folder/), { target: { value: "/home/o/kb" } });
      expect((within(dialog).getByLabelText(/Folder/) as HTMLInputElement).value).toBe("/home/o/kb");
    });

    it("with the bridge, a secondary Button beside the Folder field puts the chosen path in it, which goes to contexts.set unchanged", async () => {
      let calls = 0;
      host.gongbang = { chooseFolder: async () => (calls++, "/Users/o/kb") };
      const dialog = await openDialog();
      const choose = within(dialog).getByRole("button", { name: "Choose folder…" });
      expect(choose.className).toContain("border-border-strong");
      expect(choose.className).not.toContain("bg-accent");
      const folder = within(dialog).getByLabelText(/Folder/) as HTMLInputElement;
      expect(choose.parentElement).toBe(folder.parentElement);
      fireEvent.click(choose);
      await waitFor(() => expect(folder.value).toBe("/Users/o/kb"));
      expect(calls).toBe(1);
      const primary = [...document.querySelectorAll("button")].filter((b) => b.className.includes("bg-accent text-on-solid"));
      expect(primary.map((b) => b.textContent)).toContain("Add context");
      expect(primary.map((b) => b.textContent)).not.toContain("Choose folder…");
      fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "kb" } });
      answer = { status: 400, body: { error: 'Nothing was saved: contexts[2] "kb" (/Users/o/kb) does not exist.' } };
      fireEvent.click(within(dialog).getByRole("button", { name: "Add context" }));
      await waitFor(() => expect(posts.length).toBe(1));
      expect(posts[0]!.url).toBe("/api/v1/contexts");
      expect(JSON.parse(String(posts[0]!.init.body)).contexts.at(-1)).toEqual({ name: "kb", path: "/Users/o/kb", enabled: true });
      expect(await within(dialog).findByText(/does not exist/)).toBeTruthy();
    });

    it("Cancel (null) leaves the Folder field as it was", async () => {
      let calls = 0;
      host.gongbang = { chooseFolder: async () => (calls++, null) };
      const dialog = await openDialog();
      const folder = within(dialog).getByLabelText(/Folder/) as HTMLInputElement;
      fireEvent.change(folder, { target: { value: "~/typed" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Choose folder…" }));
      await waitFor(() => expect(calls).toBe(1));
      await act(async () => {});
      expect(folder.value).toBe("~/typed");
    });
  });
});

describe("Settings page: no config key or machinery word outside Details (rendered text)", () => {
  const KEYS = /\b(max_workers|retry_up|run_after_minutes|activity_source|skip_hosts|allow_hosts|factory\.config\.json)\b/;
  const CLAIM = /\bclaims?\b/i;
  /** The page's visible text with the [data-raw] elements and the JSON editor field (a form value) removed (code elements stay, unlike tests/web-plain-words.test.tsx). */
  const plainText = () => {
    const root = document.body.cloneNode(true) as HTMLElement;
    root.querySelectorAll("[data-raw], textarea").forEach((e) => e.remove());
    return root.textContent ?? "";
  };

  it("the Advanced tab", async () => {
    const table = await show("advanced");
    const text = plainText();
    expect(text).toContain("1 to 8");
    expect(text).not.toMatch(KEYS);
    expect(text).not.toMatch(CLAIM);
    const summary = rowOf(table, "model_by").querySelector("summary")!.textContent!;
    expect(summary).toContain("Planning");
    expect(summary).toContain("Building");
    expect(summary).not.toContain("triage");
  });

  it("the Integrations tab", async () => {
    await show("integrations");
    const text = plainText();
    expect(text).not.toMatch(KEYS);
    expect(text).not.toMatch(CLAIM);
  });
});
