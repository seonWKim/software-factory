// The confirm card's answers (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): automation.run, the one
// capability in src/api/capabilities/automation.ts, on a held write (`automation run`) that stores an accepted
// suggestion's recorded steps. Nothing runs before Confirm; Confirm checks every stored step (the browse guards, the
// secret rule, a value for each input or select, the egress scanner) before any hand-off, queues the run as one pending
// run and hands its ID, steps and values to the step browser's run; core launches no browser. Save as task saves one
// task (tasks.create) whose body holds the steps (Save as schedule: tests/automation-schedule.test.ts); with no step
// browser or no activity source selected, Confirm stops and queues nothing.

import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION, automationCapabilities, selectStepBrowser, type AutomationWiring } from "../src/api/capabilities/automation.js";
import { DECLARATIONS, REGISTRY } from "../src/api/index.js";
import { buildRegistry, callWrite } from "../src/api/registry.js";
import type { Contexts } from "../src/plugin-api.js";
import { REGISTRY as PLUGINS, withPlugin } from "../src/plugins.js";
import { NO_ACTIVITY_SOURCE, NO_STEP_BROWSER, NOT_CLAIMED } from "../src/core/automation-run.js";
import { asksSecret, stepRefusal, urlRefusal } from "../src/shared/tools/browse-steps.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { EgressScanner } from "../src/shared/egress-scanner.js";
import type { AutomationPost, AutomationStep, StepBrowser } from "../src/shared/step-browser.js";
import { AUTOMATION_CAPABILITY, AUTOMATION_COMMAND, automationTask, confirmCard, stepLine, stepsOfArgs, stepsOfText } from "../src/shared/step-browser.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { FakeStepBrowser } from "./helpers/fakes/step-browser.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner@example.com" as UserId;

const STEPS: AutomationStep[] = [
  { action: "click", role: "link", name: "Invoices", url: "https://billing.example.com/" },
  { action: "input", role: "textbox", name: "Month", url: "https://billing.example.com/invoices" },
  { action: "submit", role: "button", name: "Download", url: "https://billing.example.com/invoices" },
];

/** Flags any text with "SECRET" in it, as the egress scanner flags a credential. */
const scanner: EgressScanner = { scan: async (channel, content) => (content.includes("SECRET") ? { clean: false, findings: [{ rule: "test", channel }] } : { clean: true }) };

/**
 * A store with one held `automation run` of `steps`, a registry whose automation.run hands runs to `browser` (null:
 * none selected) with an activity source selected unless `activitySource` is false, and the chat's posts.
 */
async function harness(steps: readonly AutomationStep[] = STEPS, browser: StepBrowser | null = new FakeStepBrowser(), activitySource = true) {
  const clock = new FakeClock("2026-12-04T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  const { write } = await store.holdWrite({ key: "automation:sg_1", command: AUTOMATION_COMMAND, args: steps.map((s) => JSON.stringify(s)), actor: OWNER, mode: "ask_all" });
  const posts: AutomationPost[] = [];
  const wiring: AutomationWiring = {
    browser: async () => browser,
    chat: async () => ({ post: async (p) => (posts.push(p), { created: true }) }),
    activitySource: () => activitySource,
  };
  const registry = buildRegistry([...DECLARATIONS.filter((d) => d.id !== AUTOMATION_CAPABILITY), ...automationCapabilities(wiring)]);
  const d = { store, scanner, clock };
  const answer = (input: Record<string, unknown>) => callWrite(registry, d, AUTOMATION_CAPABILITY, { id: write.id, ...input }, OWNER);
  const status = async () => (await store.getHeldWrite(write.id))!.status;
  /** The pending run a source would claim next, or null: none was queued. */
  const queued = () => store.claimPendingRun("test-source");
  const runs = () => (browser instanceof FakeStepBrowser ? browser.runs : []);
  return { store, clock, held: write, posts, answer, status, queued, runs, d };
}

const MONTH = [{ step: 2, value: "November" }];

describe("automation.run: one capability in src/api/capabilities/automation.ts", () => {
  it("is declared there once, an owner POST, and the confirm card's four buttons call it", () => {
    expect(AUTOMATION.map((c) => c.id)).toEqual([AUTOMATION_CAPABILITY]);
    expect(REGISTRY.capabilities.filter((c) => c.id === AUTOMATION_CAPABILITY).map((c) => [c.method, c.path, c.permission])).toEqual([["POST", "/api/v1/automation/:id/run", "owner"]]);
    const card = confirmCard({ id: "hw_1", args: STEPS.map((s) => JSON.stringify(s)) }, "Download the invoice");
    expect(card.buttons.map((b) => [b.label, b.capability, b.input])).toEqual([
      ["Confirm", AUTOMATION_CAPABILITY, { id: "hw_1", answer: "confirm" }],
      ["Save as task", AUTOMATION_CAPABILITY, { id: "hw_1", answer: "save_task" }],
      ["Save as schedule", AUTOMATION_CAPABILITY, { id: "hw_1", answer: "save_schedule" }],
      ["Cancel", AUTOMATION_CAPABILITY, { id: "hw_1", answer: "cancel" }],
    ]);
    expect(card.text.split("\n").slice(-STEPS.length)).toEqual(STEPS.map(stepLine));
  });

  it("reads steps back from a suggestion's lines and from the held write's arguments, in order", () => {
    const text = ["Download the invoice", ...STEPS.map((s, n) => `${n + 1}. [09:0${n}] ${s.action} ${s.role} "${s.name}" on ${s.url}`)].join("\n");
    expect(stepsOfText(text)).toEqual(STEPS);
    expect(stepsOfArgs([...STEPS.map((s) => JSON.stringify(s)), "not json"])).toEqual(STEPS);
  });
});

describe("no step runs before Confirm", () => {
  it("holding the steps runs none; Cancel runs none and refuses it, so a later Confirm runs none either", async () => {
    const h = await harness();
    expect(h.runs()).toEqual([]);
    expect(await h.answer({ answer: "cancel" })).toMatchObject({ status: 200, value: { state: "cancelled" } });
    expect(await h.status()).toBe("refused");
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409 });
    expect([h.runs(), h.posts, await h.queued()]).toEqual([[], [], null]);
  });

  it("an unknown id runs nothing", async () => {
    const h = await harness();
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: "hw_none", answer: "confirm" }, OWNER)).toMatchObject({ status: 404 });
  });
});

describe("Confirm queues one pending run and hands it to the step browser's run", () => {
  it("queues the stored steps once, then calls run with the run's ID, the checked steps and their values: state running", async () => {
    const h = await harness();
    const out = await h.answer({ answer: "confirm", values: MONTH });
    expect(out).toMatchObject({ status: 200, value: { state: "running" } });
    const run_id = (out.value as { run_id: string }).run_id;
    expect(h.runs()).toEqual([{ run_id, steps: STEPS, values: MONTH }]);
    expect(await h.store.getPendingRun(run_id)).toMatchObject({ held_id: h.held.id, steps: STEPS, status: "pending" });
    expect(await h.status()).toBe("confirmed");
    expect(h.posts).toEqual([]);
  });

  it("hands over no profile folder: run gets only the run's ID, the steps and the values", async () => {
    const keys: string[][] = [];
    const h = await harness(STEPS, { run: async (r) => (keys.push(Object.keys(r)), { claimed: true }) });
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ value: { state: "running" } });
    expect(keys).toEqual([["run_id", "steps", "values"]]);
  });

  it("a second Confirm hands over nothing more and queues nothing more", async () => {
    const h = await harness();
    await h.answer({ answer: "confirm", values: MONTH });
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409 });
    expect(h.runs()).toHaveLength(1);
    expect(await h.queued()).not.toBeNull();
    expect(await h.queued()).toBeNull();
  });

  it("a run no source claimed answers 409 with the reason", async () => {
    const h = await harness(STEPS, new FakeStepBrowser(false));
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409, value: { error: NOT_CLAIMED } });
  });

  it("a step browser that throws answers 409 naming the failure", async () => {
    const h = await harness(STEPS, { run: async () => { throw new Error("extension gone"); } });
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409, value: { error: expect.stringContaining("extension gone") } });
  });
});

describe("every step is checked before any hand-off", () => {
  it("the guards refuse a page that is not http or https, or carries credentials", () => {
    expect(urlRefusal("https://billing.example.com/")).toBeNull();
    expect(urlRefusal("javascript:alert(1)")).toMatch(/http or https/);
    expect(urlRefusal("https://me:pw@billing.example.com/")).toMatch(/credentials/);
    expect(urlRefusal("not a url")).toMatch(/not a valid URL/);
  });

  it("a step the guards refuse answers 409 naming its step: no step browser is called and nothing is queued", async () => {
    const bad = { action: "click" as const, role: "link", name: "Go", url: "file:///etc/passwd" };
    const h = await harness([STEPS[0]!, bad, STEPS[2]!]);
    const out = await h.answer({ answer: "confirm" });
    expect(out).toMatchObject({ status: 409 });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*http or https/);
    expect([h.runs(), await h.queued(), await h.status()]).toEqual([[], null, "pending"]);
  });

  it("a step the egress scanner flags answers 409 naming its step", async () => {
    const leaky = { action: "click" as const, role: "link", name: "SECRET=abc", url: "https://billing.example.com/" };
    const h = await harness([STEPS[0]!, leaky]);
    const out = await h.answer({ answer: "confirm" });
    expect(out).toMatchObject({ status: 409 });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*egress scanner/);
    expect([h.runs(), await h.queued()]).toEqual([[], null]);
  });

  it("a value the egress scanner flags is never handed over", async () => {
    expect(await stepRefusal(scanner, STEPS[1]!, "SECRET=abc")).toMatch(/egress scanner/);
    expect(await stepRefusal(scanner, STEPS[1]!, "November")).toBeNull();
    const h = await harness();
    const out = await h.answer({ answer: "confirm", values: [{ step: 2, value: "SECRET=abc" }] });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*egress scanner/);
    expect([h.runs(), await h.queued()]).toEqual([[], null]);
  });
});

describe("a step that needs an unrecorded value", () => {
  it("asks the owner in chat and hands over nothing until answered; the answer with the value hands it over", async () => {
    const h = await harness();
    expect(await h.answer({ answer: "confirm" })).toMatchObject({ status: 200, value: { state: "needs_values", steps: [2], posted: true } });
    expect([h.runs(), await h.queued()]).toEqual([[], null]);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.text).toContain('Step 2: input textbox "Month"');
    expect(await h.status()).toBe("pending");
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ value: { state: "running" } });
  });

  it("never hands over a secret, whatever value it is given: 409 naming the step", async () => {
    const password = { action: "input" as const, role: "textbox", name: "Password", url: "https://billing.example.com/login" };
    expect(asksSecret(password)).toBe(true);
    expect(asksSecret(STEPS[1]!)).toBe(false);
    const h = await harness([STEPS[0]!, password, STEPS[2]!]);
    const out = await h.answer({ answer: "confirm", values: [{ step: 2, value: "hunter2" }] });
    expect(out).toMatchObject({ status: 409 });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*secret/);
    expect([h.runs(), await h.queued()]).toEqual([[], null]);
  });

  it("never types a code field: verification, auth, 2FA and plain codes count as secrets", async () => {
    const field = (name: string): AutomationStep => ({ action: "input", role: "textbox", name, url: "https://billing.example.com/login" });
    for (const name of ["Verification code", "Auth code", "2FA code", "Code", "SMS code", "Enter the code"]) expect(asksSecret(field(name))).toBe(true);
    for (const name of ["Postal code", "ZIP code", "Promo code", "Country code"]) expect(asksSecret(field(name))).toBe(false);
    const h = await harness([STEPS[0]!, field("Verification code")]);
    const out = await h.answer({ answer: "confirm", values: [{ step: 2, value: "123456" }] });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*secret/);
    expect(h.runs()).toEqual([]);
  });

  it("does not ask the owner for a code field's value: it refuses that step instead", async () => {
    const h = await harness([STEPS[0]!, { action: "input", role: "textbox", name: "Auth code", url: "https://billing.example.com/login" }]);
    const out = await h.answer({ answer: "confirm" });
    expect(out).toMatchObject({ status: 409 });
    expect((out.value as { error: string }).error).toMatch(/^Step 2 .*secret/);
    expect(h.posts).toEqual([]);
  });
});

describe("Save as task", () => {
  it("creates one task through tasks.create whose body holds the same steps, and runs none", async () => {
    const h = await harness();
    const out = await h.answer({ answer: "save_task" });
    const task_id = automationTask(h.held).id;
    expect(out).toMatchObject({ status: 200, value: { state: "saved", task_id } });
    const tasks = await h.store.listTasks(100);
    expect(tasks.map((t) => [t.id, t.created_by, t.body])).toEqual([[task_id, OWNER, STEPS.map(stepLine).join("\n")]]);
    expect(h.runs()).toEqual([]);
    expect(await h.answer({ answer: "save_task" })).toMatchObject({ status: 409 });
    expect(await h.store.listTasks(100)).toHaveLength(1);
  });
});

describe("no step browser or no activity source selected", () => {
  it("no step browser: Confirm stops with the reason and queues nothing; the held write stays pending", async () => {
    const h = await harness(STEPS, null);
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
    expect([h.posts, await h.queued()]).toEqual([[], null]);
    expect(await h.status()).toBe("pending");
    // The declared capability selects none: the same refusal.
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
  });

  it("no activity source: Confirm answers 409 naming plugins.activity_source, calls no step browser and queues nothing", async () => {
    const h = await harness(STEPS, new FakeStepBrowser(), false);
    expect(NO_ACTIVITY_SOURCE).toContain("plugins.activity_source");
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409, value: { error: NO_ACTIVITY_SOURCE } });
    expect([h.runs(), await h.queued(), await h.status()]).toEqual([[], null, "pending"]);
  });

  it("the plain scanner passes clean steps", async () => {
    for (const s of STEPS) expect(await stepRefusal(cleanScanner, s, "x")).toBeNull();
  });
});

describe("plugins.step_browser selects the step browser Confirm hands runs to", () => {
  const ctxOf = (h: { store: Contexts["step_browser"]["store"]; clock: Contexts["step_browser"]["clock"] }) => ({ store: h.store, clock: h.clock }) as Contexts["step_browser"];
  afterEach(() => selectStepBrowser({ registry: PLUGINS, plugins: {} as never }, {} as Contexts["step_browser"]));

  it("the declared capability hands Confirm's run to the selected plugin, built on Confirm only with the store and the clock", async () => {
    const h = await harness();
    const fake = new FakeStepBrowser();
    const built: Contexts["step_browser"][] = [];
    const ctx = ctxOf(h);
    selectStepBrowser({ registry: withPlugin(PLUGINS, "step_browser", "fake", (c) => (built.push(c), fake)), plugins: { step_browser: "fake", activity_source: "chrome" } as never }, ctx);
    expect(built).toEqual([]);
    const out = await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER);
    expect(out).toMatchObject({ status: 200, value: { state: "running" } });
    expect(built).toHaveLength(1);
    expect([built[0]!.store, built[0]!.clock]).toEqual([h.store, h.clock]);
    expect(fake.runs.map((r) => r.steps)).toEqual([STEPS]);
  });

  it("with plugins.activity_source left out, the declared capability refuses Confirm and queues nothing", async () => {
    const h = await harness();
    const fake = new FakeStepBrowser();
    selectStepBrowser({ registry: withPlugin(PLUGINS, "step_browser", "fake", () => fake), plugins: { step_browser: "fake" } as never }, ctxOf(h));
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 409, value: { error: NO_ACTIVITY_SOURCE } });
    expect([fake.runs, await h.queued()]).toEqual([[], null]);
  });

  it("with plugins.activity_source left out, an integrations entry turns a source on for the next Confirm, with no restart", async () => {
    const h = await harness();
    const fake = new FakeStepBrowser();
    selectStepBrowser({ registry: withPlugin(PLUGINS, "step_browser", "fake", () => fake), plugins: { step_browser: "fake" } as never }, ctxOf(h));
    await h.store.setSettingOverride({ key: "integrations", project: "", value: JSON.stringify({ activity_source: "chrome" }), actor: OWNER });
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 200, value: { state: "running" } });
    expect(fake.runs.map((r) => r.steps)).toEqual([STEPS]);
  });

  it("left out selects none: the declared capability refuses Confirm and queues nothing", async () => {
    const h = await harness();
    selectStepBrowser({ registry: PLUGINS, plugins: {} as never }, ctxOf(h));
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
    expect([h.runs(), await h.queued()]).toEqual([[], null]);
  });
});
