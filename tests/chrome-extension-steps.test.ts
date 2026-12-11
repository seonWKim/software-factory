// The Chrome extension's flow steps (design 09-my-day): the worker registers content.js only for the opted-in hosts it
// has access to (every site under steps_scope "all", after the all-sites grant); the script reports clicks, inputs, submits and selects with only the control's role and name, never a
// value, and nothing for a password field; the worker drops a step in incognito, while paused or off the opt-in list,
// and posts the rest from their own queue to POST /api/v1/activity/steps with the visits' batches and backoff.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
type Tab = { id?: number; url?: string; incognito?: boolean; windowId?: number };
type Answer = { status: number; json(): Promise<unknown> };
type Deps = { chrome: unknown; fetch: (url: string, init: { method: string; body: string }) => Promise<Answer>; now: () => Date };
type Item = Record<string, unknown>;
type Sender = { id?: string; tab?: Tab; frameId?: number; url?: string | undefined };
const sync = (await import(pathToFileURL(join(DIR, "sync.js")).href)) as {
  INGEST_PATH: string;
  STEPS_PATH: string;
  STEPS_FLUSH_ALARM: string;
  FLUSH_ALARM: string;
  REFRESH_ALARM: string;
  BATCH_SIZE: number;
  CONTENT_SCRIPT_ID: string;
  CONTENT_FILES: string[];
  STEP_MESSAGE: string;
  pair(d: Deps, token: string): Promise<string>;
  record(d: Deps, tab: Tab): Promise<boolean>;
  onStepMessage(d: Deps, msg: unknown, sender: Sender): Promise<boolean>;
  flushSteps(d: Deps): Promise<number>;
  onAlarm(d: Deps, alarm: { name: string }): Promise<void>;
  setPaused(d: Deps, paused: boolean): Promise<string>;
  backoffMinutes(attempts: number): number;
  ALL_SITES: string[];
  stepsView(d: Deps): Promise<{ scope: string; hosts: { host: string; granted: boolean }[]; allSites: boolean }>;
  syncContentScripts(d: Deps): Promise<string[]>;
};
type StepOpts = { lists: unknown; stepsHosts: string[]; stepsScope?: string | undefined; paused: boolean; url: string; at: string };
const filter = (await import(pathToFileURL(join(DIR, "filter.js")).href)) as {
  STEP_ACTIONS: string[];
  MAX_NAME: number;
  stepFor(raw: unknown, tab: Tab, win: unknown, o: StepOpts): Item | null;
};

type Steps = {
  ACTIONS: string[];
  MAX_NAME: number;
  MESSAGE: string;
  controlOf(target: unknown): unknown;
  stepFor(el: unknown, action: string, o: { url: string; at: string; order: number }): Item | null;
};
/** steps.js as Chrome runs it: a classic script in its own global scope. */
function loadSteps(context: Record<string, unknown> = {}): Steps {
  runInNewContext(readFileSync(join(DIR, "steps.js"), "utf8"), context);
  return context.mydaySteps as Steps;
}
const steps = loadSteps();

const LISTS = { skip_hosts: ["bank.com"], allow_hosts: [] };
const WIN = { id: 1, incognito: false };
const tab = (url: string, more: Partial<Tab> = {}): Tab => ({ id: 7, url, incognito: false, windowId: 1, ...more });

/** A fake chrome (storage, alarms, badge, windows, permissions, scripting) and a fake factory for both routes. */
function fakes(stepsHosts: string[] = ["docs.example.com"], granted: string[] = stepsHosts, scope?: string) {
  const store = new Map<string, unknown>();
  const alarms = new Map<string, Record<string, number>>();
  const registered = new Map<string, { id: string; matches: string[]; js: string[] }>();
  const posts: { url: string; body: Record<string, unknown> & { token: string } }[] = [];
  const state = { down: false, stepsHosts, scope, allSites: false, granted: new Set(granted.flatMap((h) => [`*://*.${h}/*`])), windows: new Map([[1, WIN]]) };
  const allSite = (o: string) => state.allSites && ["http://*/*", "https://*/*"].includes(o);
  const chrome = {
    runtime: { id: "ext" },
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
      set: async (v: Record<string, unknown>) => { for (const [k, x] of Object.entries(v)) store.set(k, structuredClone(x)); },
    } },
    alarms: { get: async (n: string) => alarms.get(n), create: async (n: string, o: Record<string, number>) => { alarms.set(n, o); } },
    action: { setBadgeText: async () => undefined },
    windows: { get: async (id: number) => { const w = state.windows.get(id); if (!w) throw new Error("No window"); return w; } },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every((o) => allSite(o) || state.granted.has(o)) },
    scripting: {
      getRegisteredContentScripts: async ({ ids }: { ids: string[] }) => ids.flatMap((id) => (registered.has(id) ? [structuredClone(registered.get(id)!)] : [])),
      registerContentScripts: async (scripts: { id: string; matches: string[]; js: string[] }[]) => {
        for (const s of scripts) { if (registered.has(s.id)) throw new Error("Duplicate script ID"); registered.set(s.id, structuredClone(s)); }
      },
      unregisterContentScripts: async ({ ids }: { ids: string[] }) => { for (const id of ids) registered.delete(id); },
    },
  };
  const fetch = async (url: string, init: { method: string; body: string }): Promise<Answer> => {
    if (state.down) throw new TypeError("Failed to fetch");
    const body = JSON.parse(init.body) as (typeof posts)[number]["body"];
    posts.push({ url, body });
    const answer = url.endsWith(sync.STEPS_PATH)
      ? { stored: (body.steps as Item[]).length, skipped: 0 }
      : { stored: (body.events as Item[]).length, skipped: 0, ...LISTS, steps_hosts: state.stepsHosts, ...(state.scope === undefined ? {} : { steps_scope: state.scope }) };
    return { status: 200, json: async () => answer };
  };
  let clock = Date.parse("2026-12-04T09:00:00.000Z");
  const deps: Deps = { chrome, fetch, now: () => new Date(clock++) };
  return { deps, store, alarms, registered, posts, state };
}

type Fakes = ReturnType<typeof fakes>;
const RAW = { url: "https://evil.example/", at: "2026-12-04T09:00:01.000Z", action: "click", role: "button", name: "Save", order: 0 };
const sender = (t: Tab, more: Partial<Sender> = {}): Sender => ({ id: "ext", tab: t, frameId: 0, url: t.url, ...more });
const message = (step: Item = RAW) => ({ type: sync.STEP_MESSAGE, step });
const queuedSteps = (f: Fakes) => (f.store.get("steps_queue") as Item[] | undefined) ?? [];
const stepPosts = (f: Fakes) => f.posts.filter((p) => p.url.endsWith(sync.STEPS_PATH));

async function paired(...args: Parameters<typeof fakes>) {
  const f = fakes(...args);
  await sync.pair(f.deps, "tok");
  f.posts.length = 0;
  return f;
}

/**
 * A fake element: attributes, child nodes, labels, a parent for closest(), and every property that holds the owner's
 * data (value, text, selection) set to throw when read, so a test fails if the script ever reads one.
 */
function el(tagName: string, attrs: Record<string, string> = {}, childNodes: unknown[] = [], labels: unknown[] = []): Item {
  const node: Item = {
    nodeType: 1, tagName, childNodes, labels,
    getAttribute: (n: string) => attrs[n] ?? null,
    closest(this: Item): unknown {
      const t = tagName.toUpperCase();
      const control = (t === "A" && "href" in attrs) || ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"].includes(t) || "role" in attrs;
      return control ? this : ((this.parent as Item | undefined)?.closest as (() => unknown) | undefined)?.call(this.parent) ?? null;
    },
  };
  for (const secret of ["value", "textContent", "innerText", "innerHTML", "outerHTML", "selectedOptions", "selectedIndex", "checked", "files", "defaultValue"]) {
    Object.defineProperty(node, secret, { get: () => { throw new Error(`read ${secret}`); } });
  }
  for (const c of childNodes) if (c && typeof c === "object") (c as Item).parent = node;
  return node;
}
const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });
const AT = "2026-12-04T09:00:00.000Z";
const at = (order = 0) => ({ url: "https://docs.example.com/a", at: AT, order });

describe("the content script is registered dynamically, only for opted-in hosts", () => {
  it("registers steps.js then content.js for exactly the opted-in hosts it has access to, and none before pairing", async () => {
    const f = fakes(["docs.example.com", "tracker.example.org", "nope.example.net"], ["docs.example.com", "tracker.example.org"]);
    expect(f.registered.size).toBe(0);
    await sync.pair(f.deps, "tok");
    const script = f.registered.get(sync.CONTENT_SCRIPT_ID)!;
    expect(script.js).toEqual(["steps.js", "content.js"]);
    expect(script.matches).toEqual(["*://*.docs.example.com/*", "*://*.tracker.example.org/*"]);
    expect([...f.registered.keys()]).toEqual([sync.CONTENT_SCRIPT_ID]);
  });

  it("registers nothing with an empty opt-in list, so no site runs extension code", async () => {
    const f = await paired([]);
    expect(f.registered.size).toBe(0);
    const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty("content_scripts");
  });

  it("drops a step from a host that is not opted in, or from another extension or a sub-frame", async () => {
    const f = await paired();
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://other.example.com/")))).toBe(false);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/"), { id: "other" }))).toBe(false);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/"), { frameId: 3 }))).toBe(false);
    expect(await sync.onStepMessage(f.deps, { type: "else", step: RAW }, sender(tab("https://docs.example.com/")))).toBe(false);
    expect(queuedSteps(f)).toEqual([]);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://app.docs.example.com/x")))).toBe(true);
    expect(queuedSteps(f).map((s) => s.url)).toEqual(["https://app.docs.example.com/x"]);
  });

  it("the popup names where the opt-in list is and leaves registering to the worker, so the two never race", () => {
    expect(readFileSync(join(DIR, "popup.html"), "utf8")).toContain("Settings &gt; Integrations &gt; Activity");
    expect(readFileSync(join(DIR, "popup.js"), "utf8")).not.toContain("syncContentScripts");
    expect(readFileSync(join(DIR, "background.js"), "utf8")).toMatch(/permissions\.onAdded\.addListener\([^\n]*syncContentScripts/);
  });
});

describe("a host removed from the opt-in list", () => {
  it("loses its content script at the next list refresh, and its queued steps are not sent", async () => {
    const f = await paired(["docs.example.com", "wiki.example.org"]);
    await sync.onStepMessage(f.deps, message(), sender(tab("https://wiki.example.org/p")));
    f.state.stepsHosts = ["docs.example.com"];
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.registered.get(sync.CONTENT_SCRIPT_ID)!.matches).toEqual(["*://*.docs.example.com/*"]);
    expect(stepPosts(f)).toEqual([]);
    expect(queuedSteps(f)).toEqual([]);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://wiki.example.org/p")))).toBe(false);

    f.state.stepsHosts = [];
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.registered.has(sync.CONTENT_SCRIPT_ID)).toBe(false);
  });
});

describe("no step in incognito or while paused", () => {
  it("drops a step from an incognito tab or window", async () => {
    const f = await paired();
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/", { incognito: true })))).toBe(false);
    f.state.windows.set(2, { id: 2, incognito: true });
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/", { windowId: 2 })))).toBe(false);
    expect(queuedSteps(f)).toEqual([]);
  });

  it("drops every step while paused and sends none, and records again after resume", async () => {
    const f = await paired();
    await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/before")));
    await sync.setPaused(f.deps, true);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/during")))).toBe(false);
    await sync.onAlarm(f.deps, { name: sync.STEPS_FLUSH_ALARM });
    expect(stepPosts(f)).toEqual([]);
    await sync.setPaused(f.deps, false);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/after")))).toBe(true);
    await sync.onAlarm(f.deps, { name: sync.STEPS_FLUSH_ALARM });
    expect(stepPosts(f).flatMap((p) => p.body.steps as Item[]).map((s) => s.url)).toEqual(["https://docs.example.com/before", "https://docs.example.com/after"]);
  });
});

describe("what a step holds", () => {
  it("has only page url, time, action, role, name and order, with the four actions", async () => {
    expect(steps.ACTIONS).toEqual(["click", "input", "submit", "select"]);
    expect(filter.STEP_ACTIONS).toEqual(steps.ACTIONS);
    const button = el("BUTTON", {}, [text(" Save "), el("SPAN", {}, [text("draft")])]);
    expect(steps.stepFor(button, "click", at(3))).toEqual({ url: "https://docs.example.com/a", at: AT, action: "click", role: "button", name: "Save draft", order: 3 });
    expect(steps.stepFor(button, "scroll", at())).toBeNull();
  });

  it("names a control by aria-label, else its label's text, else a button's or link's own text, at most 80 characters", () => {
    expect(steps.stepFor(el("INPUT", { type: "text", "aria-label": "Search docs" }), "input", at())).toMatchObject({ role: "textbox", name: "Search docs" });
    const label = el("LABEL", {}, [text("Country"), el("SELECT", {}, [el("OPTION", {}, [text("Secretland")])])]);
    expect(steps.stepFor(el("SELECT", {}, [], [label]), "select", at())).toMatchObject({ role: "combobox", name: "Country" });
    expect(steps.stepFor(el("A", { href: "/x" }, [text("Open report")]), "click", at())).toMatchObject({ role: "link", name: "Open report" });
    expect(steps.stepFor(el("DIV", { role: "tab", "aria-label": "Inbox" }), "click", at())).toMatchObject({ role: "tab", name: "Inbox" });
    expect(steps.stepFor(el("FORM", {}), "submit", at())).toMatchObject({ role: "form", name: "" });
    const long = steps.stepFor(el("BUTTON", { "aria-label": "x".repeat(200) }), "click", at())!;
    expect(steps.MAX_NAME).toBe(80);
    expect(long.name).toBe("x".repeat(80));
  });

  it("the worker keeps only the step fields, takes the page url from Chrome, and cuts the name to 80", async () => {
    const f = await paired();
    const raw = { ...RAW, name: "n".repeat(120), value: "typed secret", text: "inner", extra: 1 };
    await sync.onStepMessage(f.deps, message(raw), sender(tab("https://docs.example.com/p")));
    await sync.flushSteps(f.deps);
    const [step] = stepPosts(f)[0]!.body.steps as Item[];
    expect(Object.keys(step!).sort()).toEqual(["action", "at", "name", "order", "role", "url"]);
    expect(step).toEqual({ url: "https://docs.example.com/p", at: RAW.at, action: "click", role: "button", name: "n".repeat(filter.MAX_NAME), order: 0 });
    const accepted = REGISTRY.capabilities.find((c) => c.id === "activity.steps")!.input as unknown as { fields: { steps: { json(): { items: { properties: object } } } } };
    expect(Object.keys(accepted.fields.steps.json().items.properties).sort()).toEqual(Object.keys(step!).sort());
  });
});

describe("no value is sent", () => {
  it("never reads a value, a field's text or a selection, and the label skips the fields inside it", () => {
    const area = el("TEXTAREA", { "aria-label": "Notes" });
    expect(steps.stepFor(area, "input", at())).toMatchObject({ role: "textbox", name: "Notes" });
    const select = el("SELECT", { multiple: "" }, [el("OPTION", {}, [text("Private choice")])]);
    expect(steps.stepFor(select, "select", at())).toMatchObject({ role: "listbox", name: "" });
    const wrapped = el("INPUT", { type: "email" });
    const label = el("LABEL", {}, [text("Email"), wrapped]);
    expect(steps.stepFor(el("INPUT", { type: "email" }, [], [label]), "input", at())).toMatchObject({ name: "Email" });
    const editable = el("DIV", {}, [text("draft text")]);
    editable.isContentEditable = true;
    const box = el("LABEL", {}, [text("Body"), editable]);
    expect(steps.stepFor(el("DIV", { role: "textbox" }, [], [box]), "input", at())).toMatchObject({ name: "Body" });
    for (const file of ["steps.js", "content.js"]) {
      const code = readFileSync(join(DIR, file), "utf8");
      expect(code, file).not.toMatch(/\.(value|innerText|textContent|innerHTML|selectedOptions|selectedIndex|checked)\b/);
    }
  });

  it("gives no step for a password field, by its type or its autocomplete hint, on any action", () => {
    for (const action of ["click", "input", "submit", "select"]) {
      expect(steps.stepFor(el("INPUT", { type: "password", "aria-label": "Password" }), action, at())).toBeNull();
      expect(steps.stepFor(el("INPUT", { type: "PASSWORD" }), action, at())).toBeNull();
      expect(steps.stepFor(el("INPUT", { type: "text", autocomplete: "current-password" }), action, at())).toBeNull();
      expect(steps.stepFor(el("INPUT", { type: "text", autocomplete: "username new-password" }), action, at())).toBeNull();
    }
    const field = el("INPUT", { type: "password" });
    const wrap = el("DIV", {}, [field]);
    expect(steps.controlOf(field)).toBe(field);
    expect(steps.controlOf(wrap)).toBeNull();
  });

  it("content.js sends a step for a click, change, select and submit, and nothing for a password field or off a control", () => {
    const listeners = new Map<string, (e: { target: unknown; isTrusted?: boolean }) => void>();
    const sent: { type: string; step: Item }[] = [];
    const context: Record<string, unknown> = {
      location: { href: "https://docs.example.com/form" },
      document: {
        addEventListener: (type: string, fn: (e: { target: unknown; isTrusted?: boolean }) => void, capture: boolean) => {
          expect(capture).toBe(true);
          listeners.set(type, (e) => fn({ isTrusted: true, ...e }));
        },
      },
      chrome: { runtime: { sendMessage: async (m: { type: string; step: Item }) => { sent.push(m); } } },
    };
    loadSteps(context);
    runInNewContext(readFileSync(join(DIR, "content.js"), "utf8"), context);
    runInNewContext(readFileSync(join(DIR, "content.js"), "utf8"), context);
    expect([...listeners.keys()].sort()).toEqual(["change", "click", "submit"]);
    const inner = el("SPAN", {}, [text("Send")]);
    const button = el("BUTTON", {}, [inner]);
    listeners.get("click")!({ target: inner });
    listeners.get("click")!({ target: el("P", {}, [text("plain words")]) });
    listeners.get("change")!({ target: el("INPUT", { type: "text", "aria-label": "Title" }) });
    listeners.get("change")!({ target: el("INPUT", { type: "password", "aria-label": "Password" }) });
    listeners.get("change")!({ target: el("SELECT", { "aria-label": "Size" }) });
    listeners.get("submit")!({ target: el("FORM", { "aria-label": "Sign up" }) });
    expect(button).toBeTruthy();
    expect(sent.every((m) => m.type === sync.STEP_MESSAGE && m.type === steps.MESSAGE)).toBe(true);
    expect(sent.map((m) => [m.step.action, m.step.role, m.step.name, m.step.order])).toEqual([
      ["click", "button", "Send", 0], ["input", "textbox", "Title", 1], ["select", "combobox", "Size", 2], ["submit", "form", "Sign up", 3],
    ]);
    for (const m of sent) expect(Object.keys(m.step).sort()).toEqual(["action", "at", "name", "order", "role", "url"]);
  });

  it("content.js sends nothing for an event the page or the runner made, only for the owner's own", () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const sent: unknown[] = [];
    const context: Record<string, unknown> = {
      location: { href: "https://docs.example.com/form" },
      document: { addEventListener: (type: string, fn: (e: unknown) => void) => { listeners.set(type, fn); } },
      chrome: { runtime: { sendMessage: async (m: unknown) => { sent.push(m); } } },
    };
    loadSteps(context);
    runInNewContext(readFileSync(join(DIR, "content.js"), "utf8"), context);
    const button = el("BUTTON", { "aria-label": "Save" });
    listeners.get("click")!({ target: button, isTrusted: false });
    listeners.get("click")!({ target: button });
    expect(sent).toEqual([]);
    listeners.get("click")!({ target: button, isTrusted: true });
    expect(sent).toHaveLength(1);
  });
});

describe("steps are queued and posted like visits", () => {
  it("queues steps in their own chrome.storage.local queue, then posts them in batches with the token to the steps route", async () => {
    const f = await paired();
    await sync.record(f.deps, tab("https://docs.example.com/page"));
    const count = sync.BATCH_SIZE * 2 + 5;
    for (let i = 0; i < count; i++) await sync.onStepMessage(f.deps, message({ ...RAW, order: i }), sender(tab(`https://docs.example.com/${i}`)));
    expect(queuedSteps(f)).toHaveLength(count);
    expect((f.store.get("queue") as Item[]).map((e) => e.url)).toEqual(["https://docs.example.com/page"]);
    expect(f.posts).toEqual([]);
    expect(f.alarms.has(sync.STEPS_FLUSH_ALARM)).toBe(true);
    await sync.onAlarm(f.deps, { name: sync.STEPS_FLUSH_ALARM });
    const posts = stepPosts(f);
    expect(posts.length).toBeGreaterThan(1);
    for (const p of posts) {
      expect(p.url).toBe(`http://localhost:4310${sync.STEPS_PATH}`);
      expect(p.body.token).toBe("tok");
      expect((p.body.steps as Item[]).length).toBeLessThanOrEqual(sync.BATCH_SIZE);
    }
    expect(sync.STEPS_PATH).toBe("/api/v1/activity/steps");
    expect(posts.flatMap((p) => p.body.steps as Item[]).map((s) => s.order)).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(queuedSteps(f)).toEqual([]);
    expect((f.store.get("queue") as Item[]).length).toBe(1);
  });

  it("a down factory keeps every step and retries with the visits' backoff through the steps' own alarm", async () => {
    const f = await paired();
    f.state.down = true;
    for (let i = 0; i < 3; i++) await sync.onStepMessage(f.deps, message({ ...RAW, order: i }), sender(tab("https://docs.example.com/")));
    const delays: number[] = [];
    for (let i = 1; i <= 4; i++) {
      await sync.onAlarm(f.deps, { name: sync.STEPS_FLUSH_ALARM });
      delays.push(f.alarms.get(sync.STEPS_FLUSH_ALARM)!.delayInMinutes!);
      expect(delays.at(-1)).toBe(sync.backoffMinutes(i));
      expect(queuedSteps(f)).toHaveLength(3);
    }
    expect(f.store.get("attempts") ?? 0).toBe(0);
    f.state.down = false;
    await sync.onAlarm(f.deps, { name: sync.STEPS_FLUSH_ALARM });
    expect(stepPosts(f).flatMap((p) => p.body.steps as Item[]).map((s) => s.order)).toEqual([0, 1, 2]);
    expect(queuedSteps(f)).toEqual([]);
    expect(f.store.get("steps_attempts")).toBe(0);
  });
});

// The runner (design 09-my-day): polls the claim route every 10 seconds while the worker is awake, runs each claimed run
// in a new tab of its own, finds each click or submit step's control by getByRole(role, { name }), waits at most 10
// seconds for a navigation or network idle, posts each result, and stops with a reason when paused, when the host is
// not granted, or when a control is not found.
type RunStep = { action: string; role: string; name: string; url: string };
type Run = { id: string; steps: RunStep[] };
type RunResult = { status: string; reason: string };
type Runner = {
  POLL_MS: number;
  STEP_LIMIT_MS: number;
  STEP_FILE: string;
  poll(d: unknown): Promise<RunResult | null>;
  startPolling(d: unknown, every: (fn: () => void, ms: number) => unknown): unknown;
};
const runner = (await import(pathToFileURL(join(DIR, "run.js")).href)) as Runner;
type RunSteps = Steps & {
  getByRole(root: unknown, role: string, o: { name: string }): unknown;
  run(root: unknown, step: { action: string; role: string; name: string }): { ok: boolean; reason?: string };
  waitIdle(d: { count: () => number; sleep: (ms: number) => Promise<void>; now: () => number }, quietMs: number, limitMs: number): Promise<boolean>;
};
const runSteps = steps as RunSteps;

/** A fake page: its controls, each recording what was done to it. */
function page(...controls: Item[]) {
  const done: string[] = [];
  for (const c of controls) {
    const label = `${String(c.tagName)}:${String((c.getAttribute as (n: string) => string | null)("aria-label"))}`;
    c.click = () => { done.push(`click ${label}`); };
    if (c.tagName === "FORM") c.requestSubmit = () => { done.push(`submit ${label}`); };
  }
  return { root: { querySelectorAll: () => controls }, done };
}

describe("a claimed step runs on its control, found by getByRole(role, { name })", () => {
  it("finds the control by its role and name, skipping password fields, and null when none matches", () => {
    const save = el("BUTTON", { "aria-label": "Save" });
    const other = el("BUTTON", { "aria-label": "Cancel" });
    const { root } = page(other, el("INPUT", { type: "password", "aria-label": "Save" }), save);
    expect(runSteps.getByRole(root, "button", { name: "Save" })).toBe(save);
    expect(runSteps.getByRole(root, "link", { name: "Save" })).toBeNull();
    expect(runSteps.getByRole(root, "textbox", { name: "Save" })).toBeNull();
  });

  it("clicks a click step's control and submits a submit step's form, by the form itself or the control's form", () => {
    const form = el("FORM", { "aria-label": "Sign up" });
    const send = el("BUTTON", { "aria-label": "Send" });
    send.form = form;
    const { root, done } = page(el("A", { href: "/x", "aria-label": "Docs" }), form, send);
    expect(runSteps.run(root, { action: "click", role: "link", name: "Docs" })).toEqual({ ok: true });
    expect(runSteps.run(root, { action: "submit", role: "form", name: "Sign up" })).toEqual({ ok: true });
    expect(runSteps.run(root, { action: "submit", role: "button", name: "Send" })).toEqual({ ok: true });
    expect(done).toEqual(["click A:Docs", "submit FORM:Sign up", "submit FORM:Sign up"]);
  });

  it("answers control not found with the role and name, and runs no input or select step (no typed values yet)", () => {
    const { root, done } = page(el("INPUT", { type: "text", "aria-label": "Title" }));
    expect(runSteps.run(root, { action: "click", role: "button", name: "Save" })).toEqual({ ok: false, reason: 'control not found: button "Save"' });
    for (const action of ["input", "select"]) {
      expect(runSteps.run(root, { action, role: "textbox", name: "Title" })).toMatchObject({ ok: false });
    }
    expect(done).toEqual([]);
  });

  it("waits for the network to go idle, and gives up at the limit while requests keep finishing", async () => {
    let clock = 0;
    let requests = 0;
    const sleep = async (ms: number) => { clock += ms; };
    expect(await runSteps.waitIdle({ count: () => requests, sleep, now: () => clock }, 500, 10_000)).toBe(true);
    expect(clock).toBeGreaterThanOrEqual(500);
    expect(clock).toBeLessThan(10_000);
    clock = 0;
    expect(await runSteps.waitIdle({ count: () => ++requests, sleep, now: () => clock }, 500, 10_000)).toBe(false);
    expect(clock).toBeGreaterThanOrEqual(10_000);
  });
});

/**
 * A paired extension with a fake factory that hands out `runs`, and a fake Chrome whose tabs, scripting and
 * permissions record every call. `navigate` maps a control name to the url its click loads; `idle` false keeps the
 * page's network busy, so only the 10-second limit ends the wait.
 */
async function runnerFakes(runs: Run[], o: { granted?: string[]; controls?: () => Item[]; navigate?: Record<string, string>; idle?: boolean } = {}) {
  const f = await paired();
  const granted = new Set(o.granted ?? ["https://docs.example.com/*"]);
  const created: Record<string, unknown>[] = [];
  const sleeps: number[] = [];
  const listeners = new Set<(id: number, change: { status?: string }) => void>();
  const tabs = new Map<number, { id: number; url: string; status: string; incognito: boolean }>();
  const injected: string[][] = [];
  const results: { url: string; body: Item }[] = [];
  const chrome = f.deps.chrome as Record<string, unknown>;
  const controls = o.controls ?? (() => [el("BUTTON", { "aria-label": "Save" }), el("FORM", { "aria-label": "Sign up" })]);
  let current = page(...controls());
  chrome.permissions = { contains: async ({ origins }: { origins: string[] }) => origins.every((x) => granted.has(x)) };
  chrome.tabs = {
    create: async (p: { url: string; active?: boolean }) => {
      created.push(p);
      const t = { id: 50 + created.length, url: p.url, status: "complete", incognito: false };
      tabs.set(t.id, t);
      return { ...t };
    },
    get: async (id: number) => ({ ...tabs.get(id)! }),
    onUpdated: { addListener: (fn: never) => listeners.add(fn), removeListener: (fn: never) => listeners.delete(fn) },
  };
  chrome.scripting = {
    executeScript: async (p: { target: { tabId: number }; files?: string[]; func?: (...a: unknown[]) => unknown; args?: unknown[] }) => {
      if (p.files) { injected.push(p.files); return [{ result: null }]; }
      const step = p.args?.[0] as { name?: string } | number;
      if (typeof step === "number") return o.idle === false ? new Promise(() => undefined) : [{ result: true }];
      const result = runSteps.run(current.root, step as never);
      const to = o.navigate?.[String(step.name)];
      if (result.ok && to) {
        const id = p.target.tabId;
        for (const fn of [...listeners]) fn(id, { status: "loading" });
        tabs.get(id)!.url = to;
        current = page(...controls());
        for (const fn of [...listeners]) fn(id, { status: "complete" });
      }
      return [{ result }];
    },
  };
  const queue = [...runs];
  const base = f.deps.fetch;
  const fetch = async (url: string, init: { method: string; body: string }) => {
    if (!url.includes("/api/v1/automation/pending")) return base(url, init);
    const body = JSON.parse(init.body) as Item;
    expect(body.token).toBe("tok");
    if (url.endsWith("/api/v1/automation/pending")) return { status: 200, json: async () => ({ run: queue.shift() ?? null }) };
    results.push({ url: url.replace("http://localhost:4310/api/v1/automation/pending/", ""), body });
    return { status: 200, json: async () => ({ recorded: true }) };
  };
  const deps = { ...f.deps, fetch, sleep: async (ms: number) => { sleeps.push(ms); } };
  return { f, deps, created, sleeps, injected, results, listeners, done: () => current.done };
}

const RUN: Run = {
  id: "pr_1",
  steps: [
    { action: "click", role: "button", name: "Save", url: "https://docs.example.com/a" },
    { action: "submit", role: "form", name: "Sign up", url: "https://docs.example.com/a" },
  ],
};
const posted = (r: Awaited<ReturnType<typeof runnerFakes>>) => r.results.map((x) => [x.url, x.body]);

describe("the runner", () => {
  it("polls the claim route every 10 seconds while the worker is awake, once at start", async () => {
    const r = await runnerFakes([]);
    const every: number[] = [];
    runner.startPolling(r.deps, (_fn, ms) => every.push(ms));
    expect(runner.POLL_MS).toBe(10_000);
    expect(every).toEqual([10_000]);
    expect(await runner.poll(r.deps)).toBeNull();
    expect(r.created).toEqual([]);
  });

  it("opens one new background tab on the first step's page, runs each step there, posts each result, then finishes done", async () => {
    const r = await runnerFakes([RUN]);
    expect(await runner.poll(r.deps)).toEqual({ status: "done", reason: "all 2 steps ran" });
    expect(r.created).toEqual([{ url: "https://docs.example.com/a", active: false }]);
    expect(r.injected.every((files) => files.length === 1 && files[0] === runner.STEP_FILE)).toBe(true);
    expect(r.done()).toEqual(["click BUTTON:Save", "submit FORM:Sign up"]);
    expect(posted(r)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: true, url: "https://docs.example.com/a" }],
      ["pr_1/step", { token: "tok", step: 2, ok: true, url: "https://docs.example.com/a" }],
      ["pr_1/finish", { token: "tok", status: "done", reason: "all 2 steps ran" }],
    ]);
    expect(r.listeners.size).toBe(0);
  });

  it("waits for a step's navigation to load and posts the page it ended on", async () => {
    const r = await runnerFakes([RUN], { navigate: { Save: "https://docs.example.com/b" } });
    expect(await runner.poll(r.deps)).toMatchObject({ status: "done" });
    expect(r.results[0]!.body).toMatchObject({ step: 1, ok: true, url: "https://docs.example.com/b" });
  });

  it("waits at most 10 seconds for a page whose network never goes idle, then posts the result", async () => {
    const r = await runnerFakes([RUN], { idle: false });
    expect(await runner.poll(r.deps)).toMatchObject({ status: "done" });
    expect(runner.STEP_LIMIT_MS).toBe(10_000);
    expect(r.sleeps.filter((ms) => ms === 10_000).length).toBeGreaterThanOrEqual(RUN.steps.length);
    expect(r.sleeps.every((ms) => ms <= 10_000)).toBe(true);
    expect(r.results.filter((x) => x.body.ok === true).map((x) => x.body.step)).toEqual([1, 2]);
  });

  it("stops with control not found, posting that step's failure and finishing failed", async () => {
    const r = await runnerFakes([{ ...RUN, steps: [RUN.steps[0]!, { ...RUN.steps[1]!, name: "Gone" }] }]);
    const reason = 'control not found: form "Gone"';
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(posted(r).slice(1)).toEqual([
      ["pr_1/step", { token: "tok", step: 2, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  it("stops with host not granted, before opening any tab", async () => {
    const r = await runnerFakes([RUN], { granted: [] });
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason: "host not granted: docs.example.com" });
    expect(r.created).toEqual([]);
    expect(r.results.map((x) => x.body.status ?? x.body.reason)).toEqual(["host not granted: docs.example.com", "failed"]);
  });

  it("stops with paused when the owner pauses during a run, and claims nothing while paused", async () => {
    const r = await runnerFakes([RUN, RUN]);
    let first = true;
    r.f.store.set("paused", false);
    const exec = ((r.deps.chrome as Record<string, Record<string, unknown>>).scripting!.executeScript as (p: unknown) => Promise<unknown>);
    (r.deps.chrome as Record<string, Record<string, unknown>>).scripting!.executeScript = async (p: { args?: unknown[] }) => {
      const out = await exec(p);
      if (first && typeof p.args?.[0] === "object") { first = false; await sync.setPaused(r.f.deps, true); }
      return out;
    };
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason: "paused" });
    expect(r.results.at(-2)!.body).toMatchObject({ step: 2, ok: false, reason: "paused" });
    expect(await runner.poll(r.deps)).toBeNull();
    expect(r.created).toHaveLength(1);
  });

  it("finishes failed with a reason when the owner closes the run's tab mid-run, so the claimed run never stays claimed", async () => {
    const r = await runnerFakes([RUN]);
    const tabs = (r.deps.chrome as Record<string, Record<string, unknown>>).tabs!;
    const get = tabs.get as (id: number) => Promise<unknown>;
    let calls = 0;
    tabs.get = async (id: number) => {
      calls += 1;
      if (calls > 2) throw new Error(`No tab with id: ${id}.`);
      return get(id);
    };
    const reason = "the run stopped on an error: No tab with id: 51.";
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(posted(r).slice(-2)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
    expect(r.listeners.size).toBe(0);
  });

  it("finishes failed with a reason when the new tab cannot be opened", async () => {
    const r = await runnerFakes([RUN]);
    (r.deps.chrome as Record<string, Record<string, unknown>>).tabs!.create = async () => { throw new Error("Tabs cannot be edited right now"); };
    const reason = "the run stopped on an error: Tabs cannot be edited right now";
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(posted(r)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  it("never reuses, closes or navigates a tab and never asks for incognito: it only creates its own", () => {
    for (const file of ["run.js", "background.js", "sync.js"]) {
      const code = readFileSync(join(DIR, file), "utf8");
      expect(code, file).not.toMatch(/tabs\.(update|remove|query|discard|reload|goBack|goForward|move)\b|windows\.create|incognito:\s*true/);
    }
    const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { incognito: string };
    expect(manifest.incognito).toBe("not_allowed");
  });
});

// Scope "all" (phase 2 of 3 of local-task-tk_3d9a04e5): the intake answer's steps_scope lets steps through on any host
// the skip and allow lists let through, and the content script runs on every site only after one all-sites grant.
describe("steps_scope all", () => {
  const raw = { action: "click", role: "button", name: "Save", order: 0, at: AT };
  const opts = (url: string, more: Partial<StepOpts> = {}): StepOpts => ({ lists: LISTS, stepsHosts: [], stepsScope: "all", paused: false, url, at: AT, ...more });

  it("stepFor keeps an unlisted host, and drops a skip-list host and every step while paused", () => {
    expect(filter.stepFor(raw, tab("https://unlisted.example/"), WIN, opts("https://unlisted.example/"))).toMatchObject({ url: "https://unlisted.example/" });
    expect(filter.stepFor(raw, tab("https://bank.com/"), WIN, opts("https://bank.com/"))).toBeNull();
    expect(filter.stepFor(raw, tab("https://login.bank.com/"), WIN, opts("https://login.bank.com/"))).toBeNull();
    expect(filter.stepFor(raw, tab("https://unlisted.example/"), WIN, opts("https://unlisted.example/", { paused: true }))).toBeNull();
    expect(filter.stepFor(raw, tab("https://unlisted.example/", { incognito: true }), WIN, opts("https://unlisted.example/"))).toBeNull();
    expect(filter.stepFor(raw, tab("https://unlisted.example/"), WIN, opts("https://unlisted.example/", { stepsScope: "listed" }))).toBeNull();
    expect(filter.stepFor(raw, tab("https://unlisted.example/"), WIN, opts("https://unlisted.example/", { stepsScope: undefined }))).toBeNull();
  });

  it("stores steps_scope from the intake answer, listed when it has none", async () => {
    const f = await paired(["docs.example.com"], ["docs.example.com"], "all");
    expect(f.store.get("steps_scope")).toBe("all");
    f.state.scope = "listed";
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.store.get("steps_scope")).toBe("listed");
    f.state.scope = "all";
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    f.state.scope = undefined;
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.store.get("steps_scope")).toBe("listed");
  });

  it("queues a step on an unlisted host but none from a skip-list host or while paused", async () => {
    const f = await paired([], [], "all");
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://bank.com/")))).toBe(false);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://unlisted.example/a")))).toBe(true);
    await sync.setPaused(f.deps, true);
    expect(await sync.onStepMessage(f.deps, message(), sender(tab("https://unlisted.example/b")))).toBe(false);
    expect(queuedSteps(f).map((s) => s.url)).toEqual(["https://unlisted.example/a"]);
  });

  it("registers nothing without the all-sites grant, and every host once it is given", async () => {
    const f = await paired(["docs.example.com"], [], "all");
    expect(f.registered.size).toBe(0);
    expect(await sync.stepsView(f.deps)).toEqual({ scope: "all", hosts: [], allSites: false });
    f.state.allSites = true;
    expect(await sync.syncContentScripts(f.deps)).toEqual(["*://*/*"]);
    const script = f.registered.get(sync.CONTENT_SCRIPT_ID)!;
    expect(script.matches).toEqual(["*://*/*"]);
    expect(script.js).toEqual(["steps.js", "content.js"]);
    expect(await sync.stepsView(f.deps)).toEqual({ scope: "all", hosts: [], allSites: true });
    expect(sync.ALL_SITES).toEqual(["http://*/*", "https://*/*"]);
    const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { optional_host_permissions: string[] };
    for (const o of sync.ALL_SITES) expect(manifest.optional_host_permissions).toContain(o);
  });

  it("an opted-in host's own grant does not register anything under scope all", async () => {
    const f = await paired(["docs.example.com"], ["docs.example.com"], "all");
    expect(f.registered.size).toBe(0);
    expect(await sync.syncContentScripts(f.deps)).toEqual([]);
  });

  it("removes the all-sites script when the grant is taken back or the scope goes back to listed", async () => {
    const f = fakes(["docs.example.com"], ["docs.example.com"], "all");
    f.state.allSites = true;
    await sync.pair(f.deps, "tok");
    expect(f.registered.get(sync.CONTENT_SCRIPT_ID)!.matches).toEqual(["*://*/*"]);
    f.state.allSites = false;
    await sync.syncContentScripts(f.deps);
    expect(f.registered.has(sync.CONTENT_SCRIPT_ID)).toBe(false);

    f.state.allSites = true;
    await sync.syncContentScripts(f.deps);
    f.state.scope = "listed";
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(f.registered.get(sync.CONTENT_SCRIPT_ID)!.matches).toEqual(["*://*.docs.example.com/*"]);
    expect(await sync.stepsView(f.deps)).toEqual({ scope: "listed", hosts: [{ host: "docs.example.com", granted: true }], allSites: false });
  });

  it("a flush drops, unsent, a queued step the stored scope and lists now refuse", async () => {
    const f = await paired(["docs.example.com"], ["docs.example.com"], "all");
    await sync.onStepMessage(f.deps, message(), sender(tab("https://unlisted.example/a")));
    await sync.onStepMessage(f.deps, message(), sender(tab("https://docs.example.com/b")));
    expect(queuedSteps(f).map((s) => s.url)).toEqual(["https://unlisted.example/a", "https://docs.example.com/b"]);
    f.state.scope = "listed";
    await sync.onAlarm(f.deps, { name: sync.REFRESH_ALARM });
    expect(stepPosts(f).flatMap((p) => p.body.steps as Item[]).map((s) => s.url)).toEqual(["https://docs.example.com/b"]);
    expect(queuedSteps(f)).toEqual([]);
  });

  it("the popup has one Allow all sites control for scope all, asked for from the click, and host rows only for listed", () => {
    const html = readFileSync(join(DIR, "popup.html"), "utf8");
    expect(html).toContain('<button id="allow-all" type="button" hidden>Allow all sites</button>');
    expect(html.indexOf('id="allow-all"')).toBeGreaterThan(html.indexOf('id="steps"'));
    expect(html.match(/id="allow-all"/g)).toHaveLength(1);
    const js = readFileSync(join(DIR, "popup.js"), "utf8");
    expect(js).toMatch(/import \{[^}]*\bstepsView\b[^}]*\} from "\.\/sync\.js"/);
    expect(js).toMatch(/import \{[^}]*\bALL_SITES\b[^}]*\} from "\.\/sync\.js"/);
    expect(js).toContain("All sites allowed");
    expect(js).toContain('$("allow-all").addEventListener("click", () => ask(ALL_SITES));');
    expect(js).toMatch(/const ask = \(origins\) => chrome\.permissions\.request\(\{ origins \}\)/);
  });
});
