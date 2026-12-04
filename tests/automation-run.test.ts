// The confirm card's answers (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): automation.run, the one
// capability in src/api/capabilities/automation.ts, on a held write (`automation run`) that stores an accepted
// suggestion's recorded steps. Nothing runs before Confirm; Confirm runs exactly the stored steps in a new throwaway
// profile through the browse guards and the egress scanner, and posts the result once with the end page's screenshot;
// Save as task saves one task (tasks.create) whose body holds the steps (Save as schedule: tests/automation-schedule.test.ts); with no step browser selected, Confirm stops.

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION, automationCapabilities, SELECTED_WIRING, selectStepBrowser, type AutomationWiring } from "../src/api/capabilities/automation.js";
import { DECLARATIONS, REGISTRY } from "../src/api/index.js";
import { buildRegistry, callWrite } from "../src/api/registry.js";
import type { BaseContext } from "../src/plugin-api.js";
import { REGISTRY as PLUGINS, withPlugin } from "../src/plugins.js";
import { NO_STEP_BROWSER } from "../src/core/automation-run.js";
import { asksSecret, stepRefusal, urlRefusal } from "../src/core/tools/browse-steps.js";
import type { UserId } from "../src/core/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { EgressScanner } from "../src/interfaces/egress-scanner.js";
import type { AutomationPost, AutomationStep } from "../src/interfaces/step-browser.js";
import { AUTOMATION_CAPABILITY, AUTOMATION_COMMAND, automationTask, confirmCard, stepLine, stepsOfArgs, stepsOfText } from "../src/shared/step-browser.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { FAKE_PNG, FakeStepBrowser } from "./helpers/fakes/step-browser.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner@example.com" as UserId;

const STEPS: AutomationStep[] = [
  { action: "click", role: "link", name: "Invoices", url: "https://billing.example.com/" },
  { action: "input", role: "textbox", name: "Month", url: "https://billing.example.com/invoices" },
  { action: "submit", role: "button", name: "Download", url: "https://billing.example.com/invoices" },
];

/** Flags any text with "SECRET" in it, as the egress scanner flags a credential. */
const scanner: EgressScanner = { scan: async (channel, content) => (content.includes("SECRET") ? { clean: false, findings: [{ rule: "test", channel }] } : { clean: true }) };

/** A store with one held `automation run` of `steps`, a registry whose automation.run plays on `browser` (null: none selected), and the chat's posts. */
async function harness(steps: readonly AutomationStep[] = STEPS, browser: FakeStepBrowser | null = new FakeStepBrowser()) {
  const clock = new FakeClock("2026-12-04T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  const { write } = await store.holdWrite({ key: "automation:sg_1", command: AUTOMATION_COMMAND, args: steps.map((s) => JSON.stringify(s)), actor: OWNER, mode: "ask_all" });
  const posts: AutomationPost[] = [], profiles: string[] = [];
  const wiring: AutomationWiring = {
    browser: async () => browser,
    chat: async () => ({ post: async (p) => (posts.push(p), { created: true }) }),
    profile: async () => {
      const p = await SELECTED_WIRING.profile();
      profiles.push(p.dir);
      return p;
    },
  };
  const registry = buildRegistry([...DECLARATIONS.filter((d) => d.id !== AUTOMATION_CAPABILITY), ...automationCapabilities(wiring)]);
  const d = { store, scanner, clock };
  const answer = (input: Record<string, unknown>) => callWrite(registry, d, AUTOMATION_CAPABILITY, { id: write.id, ...input }, OWNER);
  const status = async () => (await store.getHeldWrite(write.id))!.status;
  return { store, held: write, browser, posts, profiles, answer, status, d };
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
    expect(h.browser!.opened).toEqual([]);
    expect(await h.answer({ answer: "cancel" })).toMatchObject({ status: 200, value: { state: "cancelled" } });
    expect(await h.status()).toBe("refused");
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409 });
    expect([h.browser!.opened, h.browser!.ran, h.posts]).toEqual([[], [], []]);
  });

  it("an unknown id runs nothing", async () => {
    const h = await harness();
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: "hw_none", answer: "confirm" }, OWNER)).toMatchObject({ status: 404 });
  });
});

describe("Confirm runs exactly the stored steps in a throwaway profile", () => {
  it("plays each stored step once, in order, in a new empty folder under the temp folder, removed after", async () => {
    const h = await harness();
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 200, value: { state: "done", ran: 3, posted: true } });
    expect(h.browser!.ran).toEqual([{ step: STEPS[0], value: null }, { step: STEPS[1], value: "November" }, { step: STEPS[2], value: null }]);
    expect(h.browser!.opened).toEqual([{ profile_dir: h.profiles[0], empty: true }]);
    expect(h.profiles[0]!.startsWith(tmpdir())).toBe(true);
    expect(h.profiles[0]).not.toMatch(/Chrome|Chromium|Google/);
    expect(existsSync(h.profiles[0]!)).toBe(false);
    expect(h.browser!.closed).toBe(1);
    expect(await h.status()).toBe("confirmed");
  });

  it("a second Confirm runs nothing more and posts nothing more", async () => {
    const h = await harness();
    await h.answer({ answer: "confirm", values: MONTH });
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409 });
    expect([h.browser!.opened.length, h.browser!.ran.length, h.posts.length]).toEqual([1, 3, 1]);
  });
});

describe("each step passes the browse guards and the egress scanner", () => {
  it("the guards refuse a page that is not http or https, or carries credentials", () => {
    expect(urlRefusal("https://billing.example.com/")).toBeNull();
    expect(urlRefusal("javascript:alert(1)")).toMatch(/http or https/);
    expect(urlRefusal("https://me:pw@billing.example.com/")).toMatch(/credentials/);
    expect(urlRefusal("not a url")).toMatch(/not a valid URL/);
  });

  it("a step the guards refuse stops the run there: the browser never sees it or any after it", async () => {
    const bad = { action: "click" as const, role: "link", name: "Go", url: "file:///etc/passwd" };
    const h = await harness([STEPS[0]!, bad, STEPS[2]!]);
    expect(await h.answer({ answer: "confirm" })).toMatchObject({ status: 200, value: { state: "stopped", step: 2, ran: 1 } });
    expect(h.browser!.ran.map((r) => r.step)).toEqual([STEPS[0]]);
  });

  it("a step the egress scanner flags stops the run there", async () => {
    const leaky = { action: "click" as const, role: "link", name: "SECRET=abc", url: "https://billing.example.com/" };
    const h = await harness([STEPS[0]!, leaky]);
    const out = await h.answer({ answer: "confirm" });
    expect(out).toMatchObject({ status: 200, value: { state: "stopped", step: 2, ran: 1 } });
    expect((out.value as { reason: string }).reason).toMatch(/egress scanner/);
    expect(h.browser!.ran).toHaveLength(1);
  });

  it("a value the egress scanner flags is never typed", async () => {
    expect(await stepRefusal(scanner, STEPS[1]!, "SECRET=abc")).toMatch(/egress scanner/);
    expect(await stepRefusal(scanner, STEPS[1]!, "November")).toBeNull();
  });
});

describe("a step that needs an unrecorded value", () => {
  it("asks the owner in chat and types nothing until answered; the answer with the value runs it", async () => {
    const h = await harness();
    expect(await h.answer({ answer: "confirm" })).toMatchObject({ status: 200, value: { state: "needs_values", steps: [2], posted: true } });
    expect([h.browser!.opened, h.browser!.ran]).toEqual([[], []]);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.text).toContain('Step 2: input textbox "Month"');
    expect(await h.status()).toBe("pending");
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ value: { state: "done" } });
  });

  it("never types a secret, whatever value it is given: the run stops at that step", async () => {
    const password = { action: "input" as const, role: "textbox", name: "Password", url: "https://billing.example.com/login" };
    expect(asksSecret(password)).toBe(true);
    expect(asksSecret(STEPS[1]!)).toBe(false);
    const h = await harness([STEPS[0]!, password, STEPS[2]!]);
    const out = await h.answer({ answer: "confirm", values: [{ step: 2, value: "hunter2" }] });
    expect(out).toMatchObject({ value: { state: "stopped", step: 2, ran: 1 } });
    expect((out.value as { reason: string }).reason).toMatch(/secret/);
    expect(h.browser!.ran.map((r) => r.value)).not.toContain("hunter2");
  });

  it("never types a code field: verification, auth, 2FA and plain codes count as secrets", async () => {
    const field = (name: string): AutomationStep => ({ action: "input", role: "textbox", name, url: "https://billing.example.com/login" });
    for (const name of ["Verification code", "Auth code", "2FA code", "Code", "SMS code", "Enter the code"]) expect(asksSecret(field(name))).toBe(true);
    for (const name of ["Postal code", "ZIP code", "Promo code", "Country code"]) expect(asksSecret(field(name))).toBe(false);
    const h = await harness([STEPS[0]!, field("Verification code")]);
    const out = await h.answer({ answer: "confirm", values: [{ step: 2, value: "123456" }] });
    expect(out).toMatchObject({ value: { state: "stopped", step: 2, ran: 1 } });
    expect((out.value as { reason: string }).reason).toMatch(/secret/);
    expect(h.browser!.ran.map((r) => r.value)).not.toContain("123456");
  });

  it("does not ask the owner for a code field's value: it stops there instead", async () => {
    const h = await harness([STEPS[0]!, { action: "input", role: "textbox", name: "Auth code", url: "https://billing.example.com/login" }]);
    const out = await h.answer({ answer: "confirm" });
    expect(out.value).not.toMatchObject({ state: "needs_values" });
    expect(h.browser!.ran.map((r) => r.value)).toEqual([null]);
  });
});

describe("the result posts once to chat with the end page's screenshot", () => {
  it("done: one post naming every step ran, with the screenshot", async () => {
    const h = await harness();
    await h.answer({ answer: "confirm", values: MONTH });
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({ key: `automation:${h.held.id}:result`, screenshot: { mime: "image/png", base64: Buffer.from(FAKE_PNG).toString("base64") } });
    expect(h.posts[0]!.text).toContain("is done: all 3 steps ran");
  });

  it("stopped: one post naming step N and the reason, with the screenshot", async () => {
    const h = await harness(STEPS, new FakeStepBrowser(new Map([[3, "no Download button on the page"]])));
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ value: { state: "stopped", step: 3, ran: 2, reason: "no Download button on the page" } });
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.text).toContain("stopped at step 3 of 3: no Download button on the page");
    expect(h.posts[0]!.screenshot?.base64).toBe(Buffer.from(FAKE_PNG).toString("base64"));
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
    expect(h.browser!.opened).toEqual([]);
    expect(await h.answer({ answer: "save_task" })).toMatchObject({ status: 409 });
    expect(await h.store.listTasks(100)).toHaveLength(1);
  });
});

describe("no step browser selected", () => {
  it("Confirm stops with the reason and runs nothing; the held write stays pending", async () => {
    const h = await harness(STEPS, null);
    expect(await h.answer({ answer: "confirm", values: MONTH })).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
    expect([h.profiles, h.posts]).toEqual([[], []]);
    expect(await h.status()).toBe("pending");
    // The declared capability selects none: the same refusal.
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
  });

  it("the plain scanner passes clean steps", async () => {
    for (const s of STEPS) expect(await stepRefusal(cleanScanner, s, "x")).toBeNull();
  });
});

describe("plugins.step_browser selects the step browser Confirm runs on", () => {
  const BASE = {} as BaseContext;
  afterEach(() => selectStepBrowser({ registry: PLUGINS, plugins: {} as never }, BASE));

  it("the declared capability runs Confirm on the selected plugin, built on Confirm only", async () => {
    const h = await harness();
    const fake = new FakeStepBrowser();
    let built = 0;
    selectStepBrowser({ registry: withPlugin(PLUGINS, "step_browser", "fake", () => (built++, fake)), plugins: { step_browser: "fake" } as never }, BASE);
    expect(built).toBe(0);
    // The owner's chat does not exist yet, so the result is not posted; the steps still ran, in order.
    const out = await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER);
    expect(out).toMatchObject({ status: 200, value: { state: "done" } });
    expect([built, fake.ran.map((r) => r.step)]).toEqual([1, STEPS]);
  });

  it("left out selects none: the declared capability refuses Confirm and runs nothing", async () => {
    const h = await harness();
    selectStepBrowser({ registry: PLUGINS, plugins: {} as never }, BASE);
    expect(await callWrite(REGISTRY, h.d, AUTOMATION_CAPABILITY, { id: h.held.id, answer: "confirm", values: MONTH }, OWNER)).toMatchObject({ status: 409, value: { error: NO_STEP_BROWSER } });
    expect(h.browser!.opened).toEqual([]);
  });
});
