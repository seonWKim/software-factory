// The chrome_extension StepBrowser (design 08-schedules-actions, docs/plugins/step-browser.md): Confirm queues one
// pending run per held write with its steps and typed values, and the plugin waits up to 30 seconds on the injected
// Clock for a paired source to claim it. Claimed: claimed true. Unclaimed: the run is finished failed through
// failPendingRun and its result posted once under automation:<held write id>:result. A second call and an aborted wait
// change nothing and post nothing.

import { describe, expect, it } from "vitest";
import { answerAutomation, type AutomationDeps } from "../src/core/automation-run.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ChromeExtensionStepBrowser } from "../src/impl/step-browser/chrome-extension.js";
import { PENDING_RUN_EXPIRED } from "../src/interfaces/factory-store.js";
import type { AutomationPost, AutomationStep, StepBrowser } from "../src/interfaces/step-browser.js";
import { loadConfig } from "../src/load-config.js";
import { createPlugin, REGISTRY } from "../src/plugins.js";
import { AUTOMATION_COMMAND, stepsOfArgs } from "../src/shared/step-browser.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import { REAL, root } from "./plugins/support.js";

const TABLE = "controller_automation_pending_runs";
const OWNER = "local:owner@example.com" as UserId;
const STEPS: AutomationStep[] = [
  { action: "click", role: "link", name: "Invoices", url: "https://billing.example.com/" },
  { action: "input", role: "textbox", name: "Month", url: "https://billing.example.com/invoices" },
  { action: "submit", role: "button", name: "Download", url: "https://billing.example.com/invoices" },
];
const VALUES = [{ step: 2, value: "November" }];

/** Lets the plugin's store reads and the test's awaits run before the clock moves. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

async function setup() {
  const clock = new FakeClock("2026-12-05T10:00:00.000Z");
  const { store } = await newStore(clock);
  const posts: AutomationPost[] = [];
  const chat = { post: async (p: AutomationPost) => (posts.push(p), { created: true }) };
  const plugin = (await createPlugin(REGISTRY, "step_browser", "chrome_extension", { store, clock, chat } as never)) as StepBrowser;
  const row = async (id: string) => (await store.db.all(`SELECT * FROM ${TABLE} WHERE id = ?`, [id]))[0];
  /** Moves the clock `ms` forward a second at a time, letting the plugin poll in between. */
  const advance = async (ms: number) => {
    for (let t = 0; t < ms; t += 1_000) {
      await flush();
      clock.advance(Math.min(1_000, ms - t));
    }
    await flush();
  };
  return { clock, store, posts, chat, plugin, row, advance };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** One queued run with typed values, and the plugin's run on it, tracked so a test can see whether it settled. */
async function started(s: Setup, signal?: AbortSignal) {
  const { run } = await s.store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS, values: VALUES });
  let settled = false;
  const answer = s.plugin.run({ run_id: run.id, steps: STEPS, values: VALUES, ...(signal && { signal }) });
  answer.then(() => (settled = true), () => (settled = true));
  return { run, answer, settled: () => settled };
}

describe("chrome_extension: discovery and selection", () => {
  it("is a StepBrowser plugin whose descriptor sits in src/impl/step-browser/", async () => {
    expect(REGISTRY.step_browser.interface).toBe("StepBrowser");
    expect(Object.keys(REGISTRY.step_browser.plugins)).toContain("chrome_extension");
    expect((await setup()).plugin).toBeInstanceOf(ChromeExtensionStepBrowser);
  });

  it("plugins.step_browser = chrome_extension selects it; leaving the key out selects none", async () => {
    const plugins = REAL.plugins as Record<string, unknown>;
    const chosen = await loadConfig(root({ ...REAL, plugins: { ...plugins, step_browser: "chrome_extension" } }));
    expect(chosen.plugins.step_browser).toBe("chrome_extension");
    const { step_browser: _, ...without } = plugins;
    const none = await loadConfig(root({ ...REAL, plugins: without }));
    expect(none.plugins.step_browser).toBeUndefined();
  });
});

describe("chrome_extension: Confirm queues the run and the plugin waits for a claim", () => {
  it("queues one pending run per held write with its steps and typed values, once, and hands the plugin that run's ID", async () => {
    const s = await setup();
    await s.store.claimOwner(OWNER);
    const { write } = await s.store.holdWrite({ key: "automation:sg_1", command: AUTOMATION_COMMAND, args: STEPS.map((x) => JSON.stringify(x)), actor: OWNER, mode: "ask_all" });
    const handed: string[] = [];
    const browser: StepBrowser = { run: (r) => (handed.push(r.run_id), s.plugin.run(r)) };
    const d: AutomationDeps = {
      store: s.store, scanner: cleanScanner, chat: s.chat, browser: async () => browser, activitySource: true, steps: stepsOfArgs,
      saveTask: async () => ({ refuse: "unused" }), saveSchedule: async () => ({ refuse: "unused" }),
    };
    const answer = answerAutomation(d, { id: write.id, answer: "confirm", values: VALUES });
    await s.advance(3_000);
    const rows = await s.store.db.all(`SELECT * FROM ${TABLE} WHERE held_id = ?`, [write.id]);
    expect(rows.map((r) => r.id)).toEqual(handed);
    expect(JSON.parse(String(rows[0]!.steps))).toEqual(STEPS);
    expect(JSON.parse(String(rows[0]!.typed_values))).toEqual(VALUES);
    expect(await s.store.claimPendingRun("browser")).toMatchObject({ id: handed[0] });
    await s.advance(1_000);
    expect(await answer).toEqual({ state: "running", run_id: handed[0] });
    expect(await answerAutomation(d, { id: write.id, answer: "confirm", values: VALUES })).toMatchObject({ state: "refused", status: 409 });
    expect(await s.store.db.all(`SELECT id FROM ${TABLE} WHERE held_id = ?`, [write.id])).toHaveLength(1);
    expect(handed).toHaveLength(1);
  });

  it("polls the pending run on the injected Clock and answers claimed true as soon as a source claims it", async () => {
    const s = await setup();
    const r = await started(s);
    await s.advance(10_000);
    expect(r.settled()).toBe(false);
    await s.store.claimPendingRun("browser");
    await s.advance(1_000);
    expect(r.settled()).toBe(true);
    expect(await r.answer).toEqual({ claimed: true });
    expect(await s.row(r.run.id)).toMatchObject({ status: "claimed", claimed_by: "browser" });
    expect(s.posts).toEqual([]);
  });

  it("a run nobody claims in 30 seconds is finished failed (PENDING_RUN_EXPIRED), its typed values cleared, and answers claimed false", async () => {
    const s = await setup();
    const r = await started(s);
    await s.advance(29_000);
    expect(r.settled()).toBe(false);
    expect(await s.row(r.run.id)).toMatchObject({ status: "pending", typed_values: JSON.stringify(VALUES) });
    await s.advance(1_000);
    expect(await r.answer).toEqual({ claimed: false });
    expect(await s.row(r.run.id)).toMatchObject({ status: "failed", reason: PENDING_RUN_EXPIRED, finished_at: "2026-12-05T10:00:30.000Z", claimed_by: null, typed_values: null });
  });

  it("posts the failure once through the context's chat, keyed automation:<held write id>:result, with the reason and no buttons", async () => {
    const s = await setup();
    const r = await started(s);
    await s.advance(30_000);
    await r.answer;
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toMatchObject({ key: "automation:hw_1:result", buttons: [] });
    expect(s.posts[0]!.text).toContain(PENDING_RUN_EXPIRED);
  });

  it("a chat that is down loses the post; the run still finishes failed and answers claimed false", async () => {
    const s = await setup();
    const down = { post: async () => Promise.reject(new Error("no owner chat channel is set up yet")) };
    const plugin = new ChromeExtensionStepBrowser({ store: s.store, clock: s.clock, chat: down });
    const { run } = await s.store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS, values: VALUES });
    const answer = plugin.run({ run_id: run.id });
    await s.advance(30_000);
    expect(await answer).toEqual({ claimed: false });
    expect(await s.row(run.id)).toMatchObject({ status: "failed", reason: PENDING_RUN_EXPIRED });
  });

  it("a second run call for the same pending run posts nothing new and changes no run", async () => {
    const s = await setup();
    const r = await started(s);
    await s.advance(30_000);
    await r.answer;
    const before = await s.row(r.run.id);
    await s.advance(5_000);
    expect(await s.plugin.run({ run_id: r.run.id, steps: STEPS, values: VALUES })).toEqual({ claimed: false });
    expect(s.posts).toHaveLength(1);
    expect(await s.row(r.run.id)).toEqual(before);
  });

  it("when the signal aborts while it waits, it stops waiting, posts nothing and changes no run", async () => {
    const s = await setup();
    const stop = new AbortController();
    const r = await started(s, stop.signal);
    await s.advance(5_000);
    const before = await s.row(r.run.id);
    stop.abort(new Error("stopped"));
    await expect(r.answer).rejects.toThrow("stopped");
    await s.advance(30_000);
    expect(s.posts).toEqual([]);
    expect(await s.row(r.run.id)).toEqual(before);
    expect(before).toMatchObject({ status: "pending", typed_values: JSON.stringify(VALUES) });
  });
});

describe("failPendingRun: fails only a pending run", () => {
  it("fails a pending run once, clearing its typed values; a claimed, finished or unknown run is left unchanged", async () => {
    const s = await setup();
    const { run } = await s.store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS, values: VALUES });
    expect(await s.store.failPendingRun({ id: run.id, reason: PENDING_RUN_EXPIRED })).toBe(true);
    expect(await s.row(run.id)).toMatchObject({ status: "failed", reason: PENDING_RUN_EXPIRED, typed_values: null });
    expect(await s.store.failPendingRun({ id: run.id, reason: "again" })).toBe(false);
    expect(await s.store.failPendingRun({ id: "apr_unknown", reason: "x" })).toBe(false);
    const other = (await s.store.enqueuePendingRun({ held_id: "hw_2", steps: STEPS, values: VALUES })).run;
    await s.store.claimPendingRun("browser");
    const claimed = await s.row(other.id);
    expect(await s.store.failPendingRun({ id: other.id, reason: "x" })).toBe(false);
    expect(await s.row(other.id)).toEqual(claimed);
  });

  it("an enqueue with no typed values stores none", async () => {
    const s = await setup();
    const { run } = await s.store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect(await s.row(run.id)).toMatchObject({ typed_values: null });
  });
});
