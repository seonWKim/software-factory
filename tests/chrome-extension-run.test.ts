// The Chrome extension's runner (design 09-my-day, run.js): while the service worker is awake it claims a confirmed run
// at POST /api/v1/automation/pending every 10 seconds, one at a time, runs it in a new tab of its own (never incognito,
// never an owner tab), finds each click or submit step's control by getByRole(role, { name }) (steps.js, injected into
// the run tab), waits at most 10 seconds for a navigation or network idle, posts each result to .../{id}/step, and
// finishes the run at .../{id}/finish: done with no reason, or failed with the reason it stopped at (paused, host not
// granted, control not found), fills an input step and picks a select step from the claim's typed values, and posts one
// screenshot of its own tab at .../{id}/screenshot before finishing done.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
type Item = Record<string, unknown>;
type RunStep = { action: string; role: string; name: string; url: string };
type Run = { id: string; steps: RunStep[]; values?: { step: number; value: string }[] };
type RunResult = { status: string; reason: string };
type Runner = {
  POLL_MS: number;
  STEP_LIMIT_MS: number;
  STEP_FILE: string;
  poll(d: unknown): Promise<RunResult | null>;
  onRunAlarm(d: unknown, a: { name: string }): Promise<void>;
  startPolling(d: unknown, every: (fn: () => void, ms: number) => unknown): unknown;
};
const runner = (await import(pathToFileURL(join(DIR, "run.js")).href)) as Runner;
type Steps = {
  getByRole(root: unknown, role: string, o: { name: string }): unknown;
  run(root: unknown, step: { action: string; role: string; name: string; value?: string }): { ok: boolean; reason?: string };
  waitIdle(d: { count: () => number; sleep: (ms: number) => Promise<void>; now: () => number }, quietMs: number, limitMs: number): Promise<boolean>;
};
/** steps.js as Chrome injects it: a classic script in its own global scope. */
const context: Record<string, unknown> = { Event: class { constructor(public type: string, init: { bubbles: boolean }) { Object.assign(this, init); } } };
runInNewContext(readFileSync(join(DIR, "steps.js"), "utf8"), context);
const steps = context.mydaySteps as Steps;

/** A fake element with attributes and labels; every property holding the owner's data throws when read. */
function el(tagName: string, attrs: Record<string, string> = {}): Item {
  const node: Item = { nodeType: 1, tagName, childNodes: [], labels: [], getAttribute: (n: string) => attrs[n] ?? null };
  for (const secret of ["value", "textContent", "innerText", "innerHTML", "selectedOptions", "checked"]) {
    Object.defineProperty(node, secret, { get: () => { throw new Error(`read ${secret}`); } });
  }
  return node;
}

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
    const { root } = page(el("BUTTON", { "aria-label": "Cancel" }), el("INPUT", { type: "password", "aria-label": "Save" }), save);
    expect(steps.getByRole(root, "button", { name: "Save" })).toBe(save);
    expect(steps.getByRole(root, "link", { name: "Save" })).toBeNull();
    expect(steps.getByRole(root, "textbox", { name: "Save" })).toBeNull();
  });

  it("clicks a click step's control and submits a submit step's form, by the form itself or the control's form", () => {
    const form = el("FORM", { "aria-label": "Sign up" });
    const send = el("BUTTON", { "aria-label": "Send" });
    send.form = form;
    const { root, done } = page(el("A", { href: "/x", "aria-label": "Docs" }), form, send);
    expect(steps.run(root, { action: "click", role: "link", name: "Docs" })).toEqual({ ok: true });
    expect(steps.run(root, { action: "submit", role: "form", name: "Sign up" })).toEqual({ ok: true });
    expect(steps.run(root, { action: "submit", role: "button", name: "Send" })).toEqual({ ok: true });
    expect(done).toEqual(["click A:Docs", "submit FORM:Sign up", "submit FORM:Sign up"]);
  });

  it("answers control not found with the role and name, for a click, input or select step", () => {
    const { root, done } = page(el("INPUT", { type: "text", "aria-label": "Title" }));
    expect(steps.run(root, { action: "click", role: "button", name: "Save" })).toEqual({ ok: false, reason: 'control not found: button "Save"' });
    for (const action of ["input", "select"]) {
      expect(steps.run(root, { action, role: "textbox", name: "Nope", value: "x" })).toEqual({ ok: false, reason: 'control not found: textbox "Nope"' });
    }
    expect(done).toEqual([]);
  });

  it("fills an input step's control and fires input then change", () => {
    const events: string[] = [];
    const box: Item = { nodeType: 1, tagName: "INPUT", childNodes: [], labels: [], getAttribute: (n: string) => ({ type: "text", "aria-label": "Title" })[n] ?? null, value: "", dispatchEvent: (e: { type: string; bubbles: boolean }) => { events.push(`${e.type}:${String(e.bubbles)}:${String(box.value)}`); } };
    const { root } = page(box);
    expect(steps.run(root, { action: "input", role: "textbox", name: "Title", value: "Hello" })).toEqual({ ok: true });
    expect(box.value).toBe("Hello");
    expect(events).toEqual(["input:true:Hello", "change:true:Hello"]);
  });

  it("picks a select step's option by value or by text, then fires change, and fails for an option that is not there", () => {
    const events: string[] = [];
    const options = [{ value: "a", textContent: "Alpha" }, { value: "b", textContent: " Beta " }];
    const choose: Item = { nodeType: 1, tagName: "SELECT", childNodes: [], labels: [], getAttribute: (n: string) => ({ "aria-label": "Letter" })[n] ?? null, options, value: "", dispatchEvent: (e: { type: string }) => { events.push(`${e.type}:${String(choose.value)}`); } };
    const { root } = page(choose);
    const pick = (value: string) => steps.run(root, { action: "select", role: "combobox", name: "Letter", value });
    expect(pick("a")).toEqual({ ok: true });
    expect(pick("Beta")).toEqual({ ok: true });
    expect(pick("Gamma")).toEqual({ ok: false, reason: 'select could not set combobox "Letter"' });
    expect(events).toEqual(["change:a", "change:b"]);
  });

  it("waits for the network to go idle, and gives up at the limit while requests keep finishing", async () => {
    let clock = 0;
    let requests = 0;
    const sleep = async (ms: number) => { clock += ms; };
    expect(await steps.waitIdle({ count: () => requests, sleep, now: () => clock }, 500, 10_000)).toBe(true);
    expect(clock).toBeGreaterThanOrEqual(500);
    expect(clock).toBeLessThan(10_000);
    clock = 0;
    expect(await steps.waitIdle({ count: () => ++requests, sleep, now: () => clock }, 500, 10_000)).toBe(false);
    expect(clock).toBeGreaterThanOrEqual(10_000);
  });
});

/**
 * A paired extension (token "tok") with a fake factory that hands out `runs`, and a fake Chrome whose tabs, scripting
 * and permissions record every call. `navigate` maps a control name to the url its click loads; `idle` false keeps the
 * page's network busy, so only the 10-second limit ends the wait.
 */
function runnerFakes(runs: Run[], o: { granted?: string[]; controls?: () => Item[]; navigate?: Record<string, string>; idle?: boolean } = {}) {
  const store = new Map<string, unknown>([["token", "tok"], ["connected", true], ["paused", false]]);
  const granted = new Set(o.granted ?? ["https://docs.example.com/*"]);
  const created: Record<string, unknown>[] = [];
  const updated: [number, { url?: string; active?: boolean }][] = [];
  const captured: unknown[] = [];
  const sleeps: number[] = [];
  const listeners = new Set<(id: number, change: { status?: string }) => void>();
  const tabs = new Map<number, { id: number; windowId: number; url: string; status: string; incognito: boolean }>();
  const injected: string[][] = [];
  const claims: Item[] = [];
  const results: { url: string; body: Item }[] = [];
  const controls = o.controls ?? (() => [el("BUTTON", { "aria-label": "Save" }), el("FORM", { "aria-label": "Sign up" })]);
  let current = page(...controls());
  const chrome = {
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
      set: async (v: Record<string, unknown>) => { for (const [k, x] of Object.entries(v)) store.set(k, structuredClone(x)); },
    } },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every((x) => granted.has(x)) },
    tabs: {
      create: async (p: { url: string; active?: boolean }): Promise<unknown> => {
        created.push(p);
        const t = { id: 50 + created.length, windowId: 7, url: p.url, status: "complete", incognito: false };
        tabs.set(t.id, t);
        return { ...t };
      },
      get: async (id: number): Promise<unknown> => ({ ...tabs.get(id)! }),
      update: async (id: number, p: { url?: string; active?: boolean }): Promise<unknown> => {
        updated.push([id, p]);
        if (p.url === undefined) return { ...tabs.get(id)! };
        for (const fn of [...listeners]) fn(id, { status: "loading" });
        tabs.get(id)!.url = p.url;
        current = page(...controls());
        for (const fn of [...listeners]) fn(id, { status: "complete" });
        return { ...tabs.get(id)! };
      },
      captureVisibleTab: async (...a: unknown[]) => { captured.push(a); return SHOT; },
      onUpdated: { addListener: (fn: never) => listeners.add(fn), removeListener: (fn: never) => listeners.delete(fn) },
    },
    scripting: {
      executeScript: async (p: { target: { tabId: number }; files?: string[]; args?: unknown[] }): Promise<unknown> => {
        if (p.files) { injected.push(p.files); return [{ result: null }]; }
        const step = p.args?.[0] as { name?: string } | number;
        if (typeof step === "number") return o.idle === false ? new Promise(() => undefined) : [{ result: true }];
        const result = steps.run(current.root, step as never);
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
    },
  };
  const queue = [...runs];
  const fetch = async (url: string, init: { method: string; body: string }) => {
    const body = JSON.parse(init.body) as Item;
    expect(init.method).toBe("POST");
    expect(body.token).toBe("tok");
    if (url === "http://localhost:4310/api/v1/automation/pending") {
      claims.push(body);
      return { status: 200, json: async () => ({ run: queue.shift() ?? null }) };
    }
    results.push({ url: url.replace("http://localhost:4310/api/v1/automation/pending/", ""), body });
    return { status: 200, json: async () => ({ recorded: true }) };
  };
  const deps = { chrome, fetch, now: () => new Date(), sleep: async (ms: number) => { sleeps.push(ms); } };
  return { deps, store, created, updated, captured, sleeps, injected, claims, results, listeners, done: () => current.done };
}

const SHOT = "data:image/jpeg;base64,AAAA";
const RUN: Run = {
  id: "pr_1",
  steps: [
    { action: "click", role: "button", name: "Save", url: "https://docs.example.com/a" },
    { action: "submit", role: "form", name: "Sign up", url: "https://docs.example.com/a" },
  ],
};
const posted = (r: ReturnType<typeof runnerFakes>) => r.results.map((x) => [x.url, x.body]);

describe("the runner", () => {
  it("claims with {token} at once and then every 10 seconds while the worker is awake", async () => {
    const r = runnerFakes([]);
    expect(await runner.poll(r.deps)).toBeNull();
    expect(r.claims).toContainEqual({ token: "tok" });
    expect(r.claims.every((c) => JSON.stringify(c) === JSON.stringify({ token: "tok" }))).toBe(true);
    const every: number[] = [];
    runner.startPolling(r.deps, (_fn, ms) => every.push(ms));
    expect(runner.POLL_MS).toBe(10_000);
    expect(every).toEqual([10_000]);
    expect(r.created).toEqual([]);
  });

  it("the run alarm triggers one claim poll, and another alarm triggers none", async () => {
    const r = runnerFakes([]);
    await runner.onRunAlarm(r.deps, { name: "refresh-lists" });
    expect(r.claims).toEqual([]);
    await runner.onRunAlarm(r.deps, { name: "run-poll" });
    expect(r.claims).toEqual([{ token: "tok" }]);
  });

  it("runs one run at a time: a poll while a run is in progress claims nothing", async () => {
    const r = runnerFakes([RUN, RUN]);
    const first = runner.poll(r.deps);
    expect(await runner.poll(r.deps)).toBeNull();
    expect(await first).toMatchObject({ status: "done" });
    expect(r.created).toHaveLength(1);
  });

  it("opens one new background tab on the first step's page, runs each step there, posts each result, then posts one screenshot of its tab and finishes done with no reason", async () => {
    const r = runnerFakes([RUN]);
    expect(await runner.poll(r.deps)).toEqual({ status: "done", reason: "" });
    expect(r.created).toEqual([{ url: "https://docs.example.com/a", active: false }]);
    expect(r.injected.every((files) => files.length === 1 && files[0] === runner.STEP_FILE)).toBe(true);
    expect(r.done()).toEqual(["click BUTTON:Save", "submit FORM:Sign up"]);
    expect(posted(r)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: true, url: "https://docs.example.com/a" }],
      ["pr_1/step", { token: "tok", step: 2, ok: true, url: "https://docs.example.com/a" }],
      ["pr_1/screenshot", { token: "tok", screenshot: SHOT }],
      ["pr_1/finish", { token: "tok", status: "done", reason: "" }],
    ]);
    expect(r.captured).toEqual([[7, { format: "jpeg", quality: 60 }]]);
    expect(r.updated).toEqual([[51, { active: true }]]);
    expect(r.listeners.size).toBe(0);
  });

  it("waits for a step's navigation to load and posts the page it ended on", async () => {
    const r = runnerFakes([RUN], { navigate: { Save: "https://docs.example.com/b" } });
    expect(await runner.poll(r.deps)).toMatchObject({ status: "done" });
    expect(r.results[0]!.body).toMatchObject({ step: 1, ok: true, url: "https://docs.example.com/b" });
  });

  it("waits at most 10 seconds for a page whose network never goes idle, then posts the result", async () => {
    const r = runnerFakes([RUN], { idle: false });
    expect(await runner.poll(r.deps)).toMatchObject({ status: "done" });
    expect(runner.STEP_LIMIT_MS).toBe(10_000);
    expect(r.sleeps).toContain(10_000);
    expect(r.sleeps.every((ms) => ms <= 10_000)).toBe(true);
    expect(r.results.filter((x) => x.body.ok === true).map((x) => x.body.step)).toEqual([1, 2]);
  });

  it("stops with control not found, posting that step's failure and finishing failed", async () => {
    const r = runnerFakes([{ ...RUN, steps: [RUN.steps[0]!, { ...RUN.steps[1]!, name: "Gone" }] }]);
    const reason = 'control not found: form "Gone"';
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(posted(r).slice(1)).toEqual([
      ["pr_1/step", { token: "tok", step: 2, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  it("fills an input step and picks a select step from the claim's values by step number, then posts the screenshot and finishes done", async () => {
    const r = runnerFakes([{
      id: "pr_3", values: [{ step: 1, value: "Hello" }, { step: 2, value: "b" }],
      steps: [
        { action: "input", role: "textbox", name: "Title", url: "https://docs.example.com/a" },
        { action: "select", role: "combobox", name: "Letter", url: "https://docs.example.com/a" },
      ],
    }], { controls: () => {
      const base = { nodeType: 1, childNodes: [], labels: [], value: "", dispatchEvent: () => true, click: () => undefined };
      const attrs = (a: Record<string, string>) => ({ getAttribute: (n: string) => a[n] ?? null });
      return [
        { ...base, ...attrs({ type: "text", "aria-label": "Title" }), tagName: "INPUT" },
        { ...base, ...attrs({ "aria-label": "Letter" }), tagName: "SELECT", options: [{ value: "b", textContent: "B" }] },
      ];
    } });
    expect(await runner.poll(r.deps)).toEqual({ status: "done", reason: "" });
    expect(posted(r).map(([url]) => url)).toEqual(["pr_3/step", "pr_3/step", "pr_3/screenshot", "pr_3/finish"]);
  });

  it("posts no screenshot for a failed or stopped run", async () => {
    const r = runnerFakes([{ id: "pr_2", steps: [{ action: "click", role: "button", name: "Missing", url: "https://docs.example.com/a" }] }]);
    expect((await runner.poll(r.deps))?.status).toBe("failed");
    expect(r.captured).toEqual([]);
    expect(posted(r).some(([url]) => String(url).endsWith("/screenshot"))).toBe(false);
  });

  it("stops with host not granted, before opening any tab", async () => {
    const r = runnerFakes([RUN], { granted: [] });
    const reason = "host not granted: docs.example.com";
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(r.created).toEqual([]);
    expect(posted(r)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  const TWO_HOSTS: Run = {
    id: "pr_3",
    steps: [
      { action: "click", role: "button", name: "Save", url: "https://a.example/x" },
      { action: "click", role: "button", name: "Save", url: "https://b.example/y" },
    ],
  };

  it("stops with host not granted at a later step on another host, without running it on the page the tab still shows", async () => {
    const r = runnerFakes([TWO_HOSTS], { granted: ["https://a.example/*"] });
    const reason = "host not granted: b.example";
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(r.done()).toEqual(["click BUTTON:Save"]);
    expect(r.updated).toEqual([]);
    expect(posted(r).slice(1)).toEqual([
      ["pr_3/step", { token: "tok", step: 2, ok: false, reason }],
      ["pr_3/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  it("navigates only its own run tab to a later step on another granted host, then runs the step there", async () => {
    const r = runnerFakes([TWO_HOSTS], { granted: ["https://a.example/*", "https://b.example/*"] });
    expect(await runner.poll(r.deps)).toEqual({ status: "done", reason: "" });
    expect(r.created).toHaveLength(1);
    expect(r.updated).toEqual([[51, { url: "https://b.example/y" }], [51, { active: true }]]);
    expect(r.done()).toEqual(["click BUTTON:Save"]);
    expect(r.results[1]!.body).toMatchObject({ step: 2, ok: true, url: "https://b.example/y" });
    expect(r.listeners.size).toBe(0);
  });

  it("stops with paused when the owner pauses during a run, and claims nothing while paused", async () => {
    const r = runnerFakes([RUN, RUN]);
    let first = true;
    const exec = r.deps.chrome.scripting.executeScript;
    r.deps.chrome.scripting.executeScript = async (p) => {
      const out = await exec(p);
      if (first && typeof p.args?.[0] === "object") { first = false; r.store.set("paused", true); }
      return out;
    };
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason: "paused" });
    expect(posted(r).slice(-2)).toEqual([
      ["pr_1/step", { token: "tok", step: 2, ok: false, reason: "paused" }],
      ["pr_1/finish", { token: "tok", status: "failed", reason: "paused" }],
    ]);
    const claimed = r.claims.length;
    expect(await runner.poll(r.deps)).toBeNull();
    expect(r.claims.length).toBe(claimed);
    expect(r.created).toHaveLength(1);
  });

  it("finishes failed with a reason when the owner closes the run's tab mid-run, so the claimed run never stays claimed", async () => {
    const r = runnerFakes([RUN]);
    const get = r.deps.chrome.tabs.get;
    let calls = 0;
    r.deps.chrome.tabs.get = async (id: number) => {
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
    const r = runnerFakes([RUN]);
    r.deps.chrome.tabs.create = async () => { throw new Error("Tabs cannot be edited right now"); };
    const reason = "the run stopped on an error: Tabs cannot be edited right now";
    expect(await runner.poll(r.deps)).toEqual({ status: "failed", reason });
    expect(posted(r)).toEqual([
      ["pr_1/step", { token: "tok", step: 1, ok: false, reason }],
      ["pr_1/finish", { token: "tok", status: "failed", reason }],
    ]);
  });

  it("never reuses, closes or navigates an owner tab, never asks for incognito and captures only its own tab in run.js: it only creates and updates its own tab", () => {
    for (const file of ["run.js", "background.js", "sync.js"]) {
      const code = readFileSync(join(DIR, file), "utf8");
      for (const call of code.match(/tabs\.update\([^,]*/g) ?? []) expect(call, file).toBe("tabs.update(tabId");
      for (const call of code.match(/await navigateTo\([^,]*,[^,]*/g) ?? []) expect(call, file).toBe("await navigateTo(deps, tab.id");
      if (file !== "run.js") expect(code, file).not.toMatch(/captureVisibleTab/);
      expect(code, file).not.toMatch(/tabs\.(remove|query|discard|reload|goBack|goForward|move)\b|windows\.create|incognito:\s*true/);
    }
    const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { incognito: string };
    expect(manifest.incognito).toBe("not_allowed");
  });

  it("background.js passes every alarm to onRunAlarm", () => {
    const code = readFileSync(join(DIR, "background.js"), "utf8");
    expect(code).toMatch(/import \{[^}]*onRunAlarm[^}]*\} from "\.\/run\.js"/);
    expect(code).toMatch(/onRunAlarm\(deps, alarm\)/);
  });

  it("background.js starts the 10-second poll when the worker starts", () => {
    const code = readFileSync(join(DIR, "background.js"), "utf8");
    expect(code).toMatch(/import \{[^}]*startPolling[^}]*\} from "\.\/run\.js"/);
    expect(code).toMatch(/^startPolling\(deps\);$/m);
  });
});
