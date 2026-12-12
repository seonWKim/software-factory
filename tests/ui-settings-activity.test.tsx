// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// tsconfig.test.json checks this file without JSX, so the page is built with createElement and its .tsx module is
// loaded by a specifier the node check skips (as tests/ui-settings-page.test.tsx does).
const PAGE_MODULE = "../web/src/views/settings.js";
const { SettingsPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { SettingsPage: FunctionComponent };

// Settings > Integrations > Activity (design 09-dashboard-settings): the paired sources from day.sources, each with
// its paired and last event time and a Switch (day.set-source); Pair (day.pair) shows the token once; the skip and
// allow lists are read-only; Clear activity opens a danger Dialog whose confirm calls day.clear. A mocked fetch, no
// live call.

const TOKEN = "tok_abc";
const AT = "2026-12-01T00:00:00.000Z";
const VIEW = {
  as_of: AT, csrf_token: TOKEN, repo: "o/r", project: "github.com/o/r", project_keys: [], keys: [], pr_only: [],
  file_keys: { editable: [], read_only: [], plugins: [] }, ignored: [], history: [],
};
const SOURCES = {
  sources: [
    { source: "browser", enabled: true, paired_at: AT, last_event_at: "2026-12-03T00:00:00.000Z" },
    { source: "shell", enabled: false, paired_at: AT, last_event_at: null },
  ],
  selected: "browser" as string | null,
  available: ["browser", "shell"],
  skip_hosts: ["mail.example", "bank.example"],
  allow_hosts: [],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const EVENTS = {
  events: [
    { seq: 2, source: "browser", host: "news.example.com", url: "https://news.example.com/", title: "Morning news", at: "2026-12-03T09:00:00.000Z", recorded_at: AT },
    { seq: 1, source: "browser", host: "docs.example.com", url: "https://docs.example.com/a", title: "Design notes", at: "2026-12-03T08:00:00.000Z", recorded_at: AT },
  ],
};

let sources: unknown = SOURCES;
let stepsHosts: string[] = [];
let scopeRows: unknown[] = [];
let integrations: unknown[] = [];
let events: unknown = EVENTS;
let posts: { url: string; body: unknown; token: string | null }[] = [];
let answers: Record<string, { status: number; body: unknown }> = {};

beforeEach(() => {
  sources = SOURCES;
  stepsHosts = [];
  scopeRows = [];
  integrations = [];
  events = EVENTS;
  posts = [];
  answers = {};
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)), token: new Headers(init.headers).get("x-csrf-token") });
      const a = answers[url] ?? { status: 200, body: {} };
      return json(a.body, a.status);
    }
    if (url === "/api/v1/settings") return json({ ...VIEW, keys: scopeRows, integrations });
    if (url === "/api/v1/calendar") return json({ plugins: [] });
    if (url === "/api/v1/contexts") return json({ source: "settings", contexts: [] });
    if (url === "/api/v1/activity/sources") return json(sources);
    if (url === "/api/v1/activity/events?limit=20") return json(events);
    if (url === "/api/v1/settings/steps-hosts") return json({ hosts: stepsHosts });
    if (url === "/api/v1/session") return json({ as_of: AT, csrf_token: TOKEN, commands_enabled: true, actor: "local:me", actor_source: "environment" });
    return new Response("{}", { status: 404 });
  }));
});

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

async function show() {
  history.replaceState(null, "", "/app/settings?tab=integrations");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(SettingsPage)));
  return screen.findByRole("region", { name: "Activity" });
}
const regions = () => [...document.querySelectorAll<HTMLElement>("section[aria-label]")].map((e) => e.getAttribute("aria-label")!);
const dialog = () => screen.getByRole("dialog");
const eventReads = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith("/api/v1/activity/events?")).length;
const eventList = (s: HTMLElement) => s.querySelector<HTMLElement>("[data-activity-events]")!;
const sourceReads = () => vi.mocked(fetch).mock.calls.filter(([u, i]) => u === "/api/v1/activity/sources" && i?.method !== "POST").length;

describe("Settings → Activity", () => {
  it("sits right after Contexts and lists each paired source with its paired time, last event time and a Switch", async () => {
    const s = await show();
    await screen.findByRole("region", { name: "Contexts" });
    const order = regions();
    expect(order.indexOf("Activity")).toBe(order.indexOf("Contexts") + 1);
    expect(s.id).toBe("activity");
    const browser = s.querySelector<HTMLElement>('[data-source="browser"]')!, shell = s.querySelector<HTMLElement>('[data-source="shell"]')!;
    expect(browser.textContent).toContain("browser");
    expect(browser.textContent).toMatch(/Paired/);
    expect(browser.textContent).toMatch(/last event/);
    expect(browser.querySelector("time[datetime='2026-12-03T00:00:00.000Z']")).not.toBeNull();
    expect(shell.textContent).toContain("none yet");
    expect(within(s).getByRole("switch", { name: "Pause recording from browser" }).getAttribute("aria-checked")).toBe("true");
    expect(within(s).getByRole("switch", { name: "Pause recording from shell" }).getAttribute("aria-checked")).toBe("false");
  });

  it("the Switch calls day.set-source with the source and the new state, then reads the list again", async () => {
    const s = await show();
    const before = sourceReads();
    answers["/api/v1/activity/sources/enabled"] = { status: 200, body: { source: "shell", enabled: true } };
    fireEvent.click(within(s).getByRole("switch", { name: "Pause recording from shell" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/api/v1/activity/sources/enabled", body: { source: "shell", enabled: true }, token: TOKEN });
    await waitFor(() => expect(sourceReads()).toBeGreaterThan(before));
  });

  it("no paired source: the line says to turn one on above, and the config file is not named", async () => {
    sources = { sources: [], selected: null, available: ["browser"], skip_hosts: [], allow_hosts: [] };
    const s = await show();
    expect(s.textContent).toContain("No source is paired yet. Turn one on above, then press Pair.");
    expect(s.textContent).not.toContain("factory.config.json");
    expect(s.textContent).not.toContain("plugins.activity_source");
  });

  it("shows one Switch per available source, on only for the selected one", async () => {
    const s = await show();
    const on = s.querySelector<HTMLElement>('[data-available="browser"] [role="switch"]')!;
    const off = s.querySelector<HTMLElement>('[data-available="shell"] [role="switch"]')!;
    expect(on.getAttribute("aria-checked")).toBe("true");
    expect(off.getAttribute("aria-checked")).toBe("false");
    expect(s.querySelectorAll("[data-available]")).toHaveLength(2);
  });

  it("turning a source on calls day.select-source with it, the one on off calls it with null, then the list is read again", async () => {
    const s = await show();
    const before = sourceReads();
    fireEvent.click(s.querySelector<HTMLElement>('[data-available="shell"] [role="switch"]')!);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/api/v1/activity/sources/select", body: { source: "shell" }, token: TOKEN });
    await waitFor(() => expect(sourceReads()).toBeGreaterThan(before));
    fireEvent.click(s.querySelector<HTMLElement>('[data-available="browser"] [role="switch"]')!);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]!.body).toEqual({ source: null });
  });

  it("Pair is off with its reason while no source is on, on once one is", async () => {
    sources = { ...SOURCES, selected: null };
    let s = await show();
    expect(within(s).getByRole("button", { name: "Pair" }).hasAttribute("disabled")).toBe(true);
    expect(s.textContent).toContain("Turn on a source first.");
    cleanup();
    sources = SOURCES;
    s = await show();
    await waitFor(() => expect(within(s).getByRole("button", { name: "Pair" }).hasAttribute("disabled")).toBe(false));
    expect(s.textContent).not.toContain("Turn on a source first.");
  });

  it("a source set in the config file is locked, and says so", async () => {
    integrations = [{ kind: "activity_source", interface: "Activity source", plugin: "browser", source: "config" }];
    const s = await show();
    await waitFor(() => expect(s.textContent).toContain("Set in the config file; change it there"));
    expect(s.querySelector('[data-available="browser"] [role="switch"]')!.getAttribute("aria-readonly")).toBe("true");
  });

  it("an applying answer shows the applying line until the list is read again, and never asks for a restart", async () => {
    const s = await show();
    answers["/api/v1/activity/sources/select"] = { status: 200, body: { source: "shell", selected: "shell", applying: true } };
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (u, i) => {
      if (u === "/api/v1/activity/sources" && i?.method !== "POST" && posts.length > 0) await gate;
      return real(u, i);
    });
    fireEvent.click(s.querySelector<HTMLElement>('[data-available="shell"] [role="switch"]')!);
    await waitFor(() => expect(s.textContent).toContain("Applying the change…"));
    expect(s.textContent?.toLowerCase()).not.toContain("restart");
    release();
    await waitFor(() => expect(s.textContent).not.toContain("Applying the change…"));
  });

  it("a paired source's Switch is labelled Pause", async () => {
    const s = await show();
    expect(s.querySelector('[data-source="browser"]')!.textContent).toContain("Pause");
  });

  it("has a Pair button (secondary, not primary) whose Dialog calls day.pair and shows the token once", async () => {
    const s = await show();
    const pair = within(s).getByRole("button", { name: "Pair" });
    expect(pair.className).not.toContain("bg-accent");
    fireEvent.click(pair);
    expect(within(dialog()).getByRole("heading").textContent).toBe("Pair activity source?");
    expect(dialog().textContent).toContain("replaces the old one");
    answers["/api/v1/activity/sources/pair"] = { status: 200, body: { source: "browser", token: "secret-pairing-token" } };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Pair" }));
    await waitFor(() => expect(dialog().textContent).toContain("secret-pairing-token"));
    expect(posts[0]).toMatchObject({ url: "/api/v1/activity/sources/pair", body: {} });
    expect(dialog().querySelector("[data-copy]")).not.toBeNull();
    expect(dialog().textContent).toMatch(/shown once and not stored/);
    fireEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.textContent).not.toContain("secret-pairing-token");
  });

  it("a Pair refusal shows in the Dialog as the server's text", async () => {
    const s = await show();
    fireEvent.click(within(s).getByRole("button", { name: "Pair" }));
    answers["/api/v1/activity/sources/pair"] = { status: 404, body: { error: "No activity source is configured." } };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Pair" }));
    await waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toBe("No activity source is configured."));
  });

  it("shows the skip and allow lists read-only, with where they are set", async () => {
    const s = await show();
    const lists = s.querySelector<HTMLElement>("[data-activity-lists]")!;
    expect(lists.tagName).toBe("DL");
    expect(lists.textContent).toContain("Skip these hosts");
    expect(lists.textContent).toContain("mail.example, bank.example");
    expect(lists.textContent).toContain("Only these hosts");
    expect(lists.textContent).toContain("All hosts");
    expect(lists.querySelectorAll("input, textarea, select, button")).toHaveLength(0);
    expect(s.textContent).toContain("activity.skip_hosts");
    expect(s.textContent).toContain("activity.allow_hosts");
  });

  it("Clear activity opens a danger Dialog whose confirm calls day.clear and then says how many were cleared", async () => {
    const s = await show();
    fireEvent.click(within(s).getByRole("button", { name: "Clear activity" }));
    expect(posts).toEqual([]);
    expect(within(dialog()).getByRole("heading").textContent).toBe("Clear all activity?");
    expect(dialog().textContent).toContain("Deletes every stored activity event. This cannot be undone.");
    const confirm = within(dialog()).getByRole("button", { name: "Clear activity" });
    expect(confirm.className).toContain("bg-failed");
    answers["/api/v1/activity/events/clear"] = { status: 200, body: { cleared: 7 } };
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts[0]).toEqual({ url: "/api/v1/activity/events/clear", body: {}, token: TOKEN });
    expect(within(s).getByRole("status").textContent).toContain("7");
  });

  it("Cancel in the Clear dialog calls nothing", async () => {
    const s = await show();
    fireEvent.click(within(s).getByRole("button", { name: "Clear activity" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts).toEqual([]);
  });

  it("lists the 20 most recent stored events from day.recent, newest first, each a ListRow with the host, the title and the time", async () => {
    const s = await show();
    await waitFor(() => expect(eventList(s).querySelectorAll("[data-list-row]")).toHaveLength(2));
    expect(vi.mocked(fetch).mock.calls.some(([u]) => u === "/api/v1/activity/events?limit=20")).toBe(true);
    expect(within(s).getByRole("heading", { name: "Recent activity" })).not.toBeNull();
    const rows = [...eventList(s).querySelectorAll<HTMLElement>("[data-list-row]")];
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Morning news"), expect.stringContaining("Design notes")]);
    expect(rows[0]!.textContent).toContain("news.example.com");
    expect(rows[0]!.querySelector("time[datetime='2026-12-03T09:00:00.000Z']")).not.toBeNull();
    expect(rows[1]!.textContent).toContain("docs.example.com");
  });

  it("shows an EmptyState when no event is stored", async () => {
    events = { events: [] };
    const s = await show();
    await waitFor(() => expect(eventList(s).textContent).toContain("No activity stored yet"));
    expect(eventList(s).querySelectorAll("[data-list-row]")).toHaveLength(0);
  });

  it("reads day.recent again after Clear activity and shows the new, empty list", async () => {
    const s = await show();
    await waitFor(() => expect(eventList(s).querySelectorAll("[data-list-row]")).toHaveLength(2));
    const before = eventReads();
    fireEvent.click(within(s).getByRole("button", { name: "Clear activity" }));
    answers["/api/v1/activity/events/clear"] = { status: 200, body: { cleared: 2 } };
    events = { events: [] };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Clear activity" }));
    await waitFor(() => expect(eventReads()).toBeGreaterThan(before));
    await waitFor(() => expect(eventList(s).textContent).toContain("No activity stored yet"));
    expect(eventList(s).querySelectorAll("[data-list-row]")).toHaveLength(0);
  });
});

// The opt-in host list (design 09-dashboard-settings, phase 1 of 3 of local-task-tk_b2536a3e): settings.steps-hosts
// read once, each host a ListRow whose OverflowMenu holds Remove, and Add host in a Dialog; both writes call
// settings.set-steps-hosts with the whole new list.
describe("Settings → Activity: sites where steps are recorded", () => {
  const STEPS = "/api/v1/settings/steps-hosts";
  const stepsList = (s: HTMLElement) => s.querySelector<HTMLElement>("[data-steps-hosts]")!;

  it("says no site is recorded while the list is empty (the default)", async () => {
    const s = await show();
    expect(within(s).getByRole("heading", { name: "Sites where steps are recorded" })).not.toBeNull();
    await waitFor(() => expect(stepsList(s).textContent).toContain("No site yet"));
    expect(stepsList(s).querySelectorAll("[data-list-row]")).toHaveLength(0);
    const empty = stepsList(s).querySelector<HTMLElement>("[data-empty]")!;
    expect(empty.textContent).toContain("No site yet");
    expect(empty.querySelectorAll("p")).toHaveLength(1);
  });

  it("lists each opted-in host as a ListRow with Remove in its OverflowMenu, which writes the list without it", async () => {
    stepsHosts = ["docs.example.com", "app.example.org"];
    const s = await show();
    await waitFor(() => expect(stepsList(s).querySelectorAll("[data-list-row]")).toHaveLength(2));
    const rows = [...stepsList(s).querySelectorAll<HTMLElement>("[data-list-row]")];
    expect(rows.map((r) => r.getAttribute("data-steps-host"))).toEqual(["docs.example.com", "app.example.org"]);
    expect(rows[0]!.querySelector("button")).not.toBeNull();
    answers[STEPS] = { status: 200, body: { hosts: ["app.example.org"] } };
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Actions for docs.example.com" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: STEPS, body: { hosts: ["app.example.org"] }, token: TOKEN });
  });

  it("Add host opens a Dialog whose confirm writes the list with the new host", async () => {
    stepsHosts = ["docs.example.com"];
    const s = await show();
    await waitFor(() => expect(stepsList(s).querySelectorAll("[data-list-row]")).toHaveLength(1));
    fireEvent.click(within(s).getByRole("button", { name: "Add host" }));
    expect(within(dialog()).getByRole("heading").textContent).toBe("Add host");
    const confirm = within(dialog()).getByRole("button", { name: "Add host" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    fireEvent.change(within(dialog()).getByLabelText("Host"), { target: { value: " App.Example.org " } });
    answers[STEPS] = { status: 200, body: { hosts: ["docs.example.com", "app.example.org"] } };
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts[0]).toEqual({ url: STEPS, body: { hosts: ["docs.example.com", "App.Example.org"] }, token: TOKEN });
  });

  it("a refused Remove shows its reason under that host's row, not below the list", async () => {
    stepsHosts = ["docs.example.com", "app.example.org"];
    const s = await show();
    await waitFor(() => expect(stepsList(s).querySelectorAll("[data-list-row]")).toHaveLength(2));
    const rows = () => [...stepsList(s).querySelectorAll<HTMLElement>("[data-list-row]")];
    answers[STEPS] = { status: 400, body: { error: "The list could not be stored." } };
    fireEvent.click(within(rows()[1]!).getByRole("button", { name: "Actions for app.example.org" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(within(rows()[1]!).getByRole("alert").textContent).toBe("The list could not be stored."));
    expect(within(rows()[0]!).queryByRole("alert")).toBeNull();
    expect(within(stepsList(s)).getAllByRole("alert")).toHaveLength(1);
  });

  it("an Add refusal stays in the Dialog as the server's text", async () => {
    const s = await show();
    await waitFor(() => expect(stepsList(s).textContent).toContain("No site yet"));
    fireEvent.click(within(s).getByRole("button", { name: "Add host" }));
    fireEvent.change(within(dialog()).getByLabelText("Host"), { target: { value: "https://x.test/a" } });
    answers[STEPS] = { status: 400, body: { error: "activity.steps_hosts must be a list of distinct host names" } };
    fireEvent.click(within(dialog()).getByRole("button", { name: "Add host" }));
    await waitFor(() => expect(within(dialog()).getByRole("alert").textContent).toContain("distinct host names"));
  });

  it("with no stored scope, Only listed sites is selected and the hint, list and Add host show", async () => {
    const s = await show();
    const group = within(s).getByRole("radiogroup", { name: "Where steps are recorded" });
    expect(within(group).getByRole("radio", { name: "Only listed sites" }).getAttribute("aria-checked")).toBe("true");
    expect(s.textContent).toContain("On these sites, and their subdomains");
    await waitFor(() => expect(stepsList(s)).not.toBeNull());
    expect(within(s).getByRole("button", { name: "Add host" })).not.toBeNull();
  });

  it("with all stored, the list, Add host and hint are hidden and the line shows", async () => {
    scopeRows = [{ key: "activity.steps_scope", value: '"all"' }];
    const s = await show();
    await waitFor(() => expect(s.textContent).toContain("Steps are recorded on every site except the skip list."));
    expect(within(s).getByRole("radio", { name: "All sites" }).getAttribute("aria-checked")).toBe("true");
    expect(s.querySelector("[data-steps-hosts]")).toBeNull();
    expect(within(s).queryByRole("button", { name: "Add host" })).toBeNull();
    expect(s.textContent).not.toContain("On these sites, and their subdomains");
    expect(within(s).getByRole("heading", { name: "Sites where steps are recorded" })).not.toBeNull();
  });

  it("choosing All sites posts the set action as JSON text; a refusal shows the server's text", async () => {
    const s = await show();
    answers["/api/v1/settings"] = { status: 400, body: { error: "activity.steps_scope must be listed or all" } };
    fireEvent.click(within(s).getByRole("radio", { name: "All sites" }));
    await waitFor(() => expect(posts.some((p) => p.url === "/api/v1/settings")).toBe(true));
    expect(posts.find((p) => p.url === "/api/v1/settings")).toEqual({ url: "/api/v1/settings", body: { action: "set", key: "activity.steps_scope", value: '"all"' }, token: TOKEN });
    await waitFor(() => expect(s.textContent).toContain("activity.steps_scope must be listed or all"));
  });
});
