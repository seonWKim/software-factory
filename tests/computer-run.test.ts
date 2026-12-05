import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { FEATURE_MAP_PREFIX, readFeatureMap } from "../src/api/feature-map.js";
import { callCapability, callWrite, openApi } from "../src/api/registry.js";
import {
  ACTION_KINDS, type ComputerAction, type ComputerGoal, type ComputerGoalAnswer, type ComputerGoalDeps, type ComputerRunAnswer, type ComputerRunDeps, GOAL_COMMAND, GOAL_STEP_CAP, GOAL_TIME_CAP_MIN,
  GOAL_TOOL, NO_COMPUTER, SKIP_APPS, computerBanks, goalOfWords, runComputer, runComputerGoal, stepWords,
} from "../src/computer/computer-run.js";
import { GOAL_DEFAULT_CAPS } from "../src/core/chat-agent-tools.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { EgressChannel, EgressScanner } from "../src/shared/egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { NOT_RUN } from "../src/computer/computer-progress.js";
import { FAKE_PNG, FakeComputer } from "./helpers/fake-computer.js";
import { newStore } from "./helpers/store.js";

// The computer run loop and computer.run (design 05-computer-use, phase 1 of 2 of local-task-tk_8d565a24): the plan
// first and nothing run without the one Confirm, the skip list before each action, secret-like text never typed, every
// screenshot and typed text through the egress scanner on channel tool_result, one run at a time under a Clock-timed
// lease in the store, and the capability declared once in the API registry.

const ROOT = join(import.meta.dirname, "..");
const OWNER = "local:owner" as UserId;
const T0 = "2026-12-05T10:00:00.000Z";
/** An AWS access key id the pattern scanner finds (rule aws_access_key). */
const SECRET = ["AKIA", "ABCDEFGHIJKLMNOP"].join(""); // built at run time, so the tracked file holds no key

/** The pattern scanner, recording every scan's channel and content. */
class RecordingScanner implements EgressScanner {
  readonly scans: { channel: EgressChannel; content: string }[] = [];
  private readonly inner = new PatternEgressScanner(async () => []);
  scan(channel: EgressChannel, content: string) {
    this.scans.push({ channel, content });
    return this.inner.scan(channel, content);
  }
}

async function setup(opts: { computer?: FakeComputer | null; banks?: string[] } = {}) {
  const { store, clock } = await newStore(new FakeClock(T0));
  const computer = opts.computer === undefined ? new FakeComputer() : opts.computer;
  const scanner = new RecordingScanner();
  let n = 0;
  const d: ComputerRunDeps = { computer, store, scanner, banks: opts.banks ?? [], newRunId: () => `cr_${++n}` };
  return { d, store, clock, computer, scanner };
}

const done = (r: unknown) => r as ComputerRunAnswer;
const PLAN: ComputerAction[] = [{ kind: "focus_app", app: "Notes" }, { kind: "click", x: 10, y: 20 }, { kind: "type", text: "milk" }, { kind: "key", keys: "return" }, { kind: "screenshot" }];

describe("nothing runs without Confirm", () => {
  it("answers the plan first and makes no call on the computer", async () => {
    const { d, computer } = await setup();
    const r = done(await runComputer(d, PLAN, false));
    expect(r).toMatchObject({ status: "planned", observations: [], reason: null });
    expect(r.plan).toEqual(["1. bring Notes to the front", "2. click at (10, 20)", '3. type "milk"', "4. press return", "5. take a screenshot"]);
    expect(computer!.calls).toEqual([]);
  });

  it("runs every action in order on the one Confirm for the plan", async () => {
    const { d, computer } = await setup();
    const r = done(await runComputer(d, PLAN, true));
    expect(r.status).toBe("done");
    expect(computer!.actions()).toEqual(["focusApp Notes", "click 10,20 left", "type", "key return", "screenshot"]);
    expect(computer!.keystrokes).toEqual(["milk", "return"]);
    expect(r.observations.find((o) => o.kind === "screenshot")).toMatchObject({ step: 5, screenshot: { image: FAKE_PNG, width: 1440, height: 900 } });
  });

  it("refuses a step that lacks a field before anything runs", async () => {
    const { d, computer } = await setup();
    expect(await runComputer(d, [{ kind: "screenshot" }, { kind: "click", x: 1 }], true)).toEqual({ status: 400, refused: "Step 2: click needs x and y." });
    expect(computer!.calls).toEqual([]);
  });
});

describe("the skip list", () => {
  for (const app of SKIP_APPS) {
    it(`stops the run with a reason while ${app} is in front, before its first action`, async () => {
      const { d, computer } = await setup({ computer: new FakeComputer({ apps: [{ name: app, front: true, window_title: "Inbox" }, { name: "Notes", front: false, window_title: "" }] }) });
      const r = done(await runComputer(d, [{ kind: "screenshot" }], true));
      expect(r).toMatchObject({ status: "stopped", observations: [] });
      expect(r.reason).toBe(`Step 1: ${app} is in front, and computer use never acts on it (skip list).`);
      expect(computer!.actions()).toEqual([]);
    });
  }

  it("lists Mail, Messages, Keychain Access, 1Password and Bitwarden", () => {
    expect(SKIP_APPS).toEqual(expect.arrayContaining(["Mail", "Messages", "Keychain Access", "1Password", "Bitwarden"]));
  });

  it("stops the run when the window in front names a bank the owner lists", async () => {
    const { d, computer } = await setup({ banks: ["Acme Bank"], computer: new FakeComputer({ apps: [{ name: "Safari", front: true, window_title: "Sign in - ACME BANK online" }] }) });
    const r = done(await runComputer(d, [{ kind: "click", x: 1, y: 1 }], true));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 1: the window in front names the bank Acme Bank, and computer use never acts on it (skip list)." });
    expect(computer!.actions()).toEqual([]);
  });

  it("a computer that refuses listApps stops the run with that refusal as its reason, and acts on nothing", async () => {
    class Refusing extends FakeComputer {
      override async listApps(): Promise<never> { throw new Error("this host cannot list apps"); }
    }
    const computer = new Refusing();
    const { d, store } = await setup({ computer });
    const r = done(await runComputer(d, [{ kind: "click", x: 1, y: 1 }], true));
    expect(r).toMatchObject({ status: "stopped", observations: [], reason: "Step 1: this host cannot list apps." });
    expect(computer.actions()).toEqual([]);
    expect(await store.claimComputerRun({ run_id: "cr_next", lease_ms: 1000 })).toBe(true);
  });

  it("checks before each action, so an app brought to the front mid-run stops the next step", async () => {
    const { d, computer } = await setup({ computer: new FakeComputer({ apps: [{ name: "Notes", front: true, window_title: "" }, { name: "Mail", front: false, window_title: "Inbox" }] }) });
    const r = done(await runComputer(d, [{ kind: "click", x: 1, y: 1 }, { kind: "focus_app", app: "Mail" }, { kind: "click", x: 2, y: 2 }], true));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 2: Mail is on the skip list, and computer use never brings it to the front." });
    expect(computer!.actions()).toEqual(["click 1,1 left"]);
  });
});

describe("secret-like text is never typed", () => {
  it("refuses the type action when the scanner finds a match, and the fake records no keystrokes", async () => {
    const { d, computer } = await setup();
    const r = done(await runComputer(d, [{ kind: "type", text: `key ${SECRET}` }], true));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 1: the text to type looks like a secret (aws_access_key); nothing was typed." });
    expect(computer!.keystrokes).toEqual([]);
    expect(computer!.actions()).toEqual([]);
  });

  it("does not echo the secret-like text in the plan", async () => {
    const { d } = await setup();
    const r = done(await runComputer(d, [{ kind: "type", text: SECRET }], false));
    expect(r.plan).toEqual(["1. type text that looks like a secret (aws_access_key): it will not be typed"]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});

describe("the egress scanner, channel tool_result", () => {
  it("scans every screenshot and typed text on tool_result before it is answered or typed", async () => {
    const { d, scanner } = await setup();
    await runComputer(d, [{ kind: "type", text: "milk" }, { kind: "screenshot" }], true);
    expect(scanner.scans.map((s) => s.channel)).toEqual(scanner.scans.map(() => "tool_result"));
    expect(scanner.scans.map((s) => s.content)).toEqual(expect.arrayContaining(["milk", FAKE_PNG]));
  });

  it("returns no screenshot the scanner finds a match in", async () => {
    const { d } = await setup({ computer: new FakeComputer({ image: `iVBORw0KGgo+${SECRET}` }) });
    const r = done(await runComputer(d, [{ kind: "screenshot" }], true));
    expect(r).toMatchObject({ status: "stopped", observations: [], reason: "Step 1: the screenshot holds what looks like a secret (aws_access_key); it was not returned." });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("returns no app list the scanner finds a match in", async () => {
    const { d } = await setup({ computer: new FakeComputer({ apps: [{ name: "Notes", front: true, window_title: SECRET }] }) });
    const r = done(await runComputer(d, [{ kind: "list_apps" }], true));
    expect(r).toMatchObject({ status: "stopped", observations: [] });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});

describe("one computer run at a time", () => {
  it("a second claim fails while the first lease is live, and succeeds once it expires on the store's Clock", async () => {
    const { store, clock } = await setup();
    expect(await store.claimComputerRun({ run_id: "cr_a", lease_ms: 60_000 })).toBe(true);
    expect(await store.claimComputerRun({ run_id: "cr_b", lease_ms: 60_000 })).toBe(false);
    clock.advance(59_999);
    expect(await store.claimComputerRun({ run_id: "cr_b", lease_ms: 60_000 })).toBe(false);
    clock.advance(1);
    expect(await store.claimComputerRun({ run_id: "cr_b", lease_ms: 60_000 })).toBe(true);
    expect(await store.releaseComputerRun("cr_a")).toBe(false);
    expect(await store.releaseComputerRun("cr_b")).toBe(true);
    expect(await store.claimComputerRun({ run_id: "cr_c", lease_ms: 60_000 })).toBe(true);
  });

  it("queues a run while another holds the slot, and runs nothing yet", async () => {
    const { d, store, computer } = await setup();
    expect(await store.claimComputerRun({ run_id: "cr_other", lease_ms: 60_000 })).toBe(true);
    expect(await runComputer(d, [{ kind: "screenshot" }], true)).toMatchObject({ status: "queued", run_id: "cr_1", position: 0, observations: [] });
    expect(computer!.calls).toEqual([]);
  });

  it("releases the slot when the run finishes or stops", async () => {
    const { d, store } = await setup();
    expect(done(await runComputer(d, [{ kind: "screenshot" }], true)).status).toBe("done");
    expect(done(await runComputer(d, [{ kind: "click", x: 99_999, y: 1 }], true))).toMatchObject({ status: "stopped", reason: expect.stringMatching(/^Step 1: click failed: /) });
    expect(await store.claimComputerRun({ run_id: "cr_next", lease_ms: 60_000 })).toBe(true);
  });

  it("a plan without Confirm claims nothing", async () => {
    const { d, store } = await setup();
    await runComputer(d, [{ kind: "screenshot" }], false);
    expect(await store.claimComputerRun({ run_id: "cr_next", lease_ms: 60_000 })).toBe(true);
  });
});

describe("computer.run in the API registry", () => {
  const cap = () => REGISTRY.capabilities.find((c) => c.id === "computer.run")!;

  it("is declared once, a POST with permission owner, a schema and a description", () => {
    expect(REGISTRY.capabilities.filter((c) => c.id === "computer.run")).toHaveLength(1);
    expect(cap()).toMatchObject({ area: "computer", method: "POST", permission: "owner", path: "/api/v1/computer/run" });
    expect(cap().description).toMatch(/Confirm/);
    expect(Object.keys(cap().input.fields)).toEqual(expect.arrayContaining(["actions", "confirm"]));
  });

  it("takes the run loop's action kinds", () => {
    const kinds = (openApi(REGISTRY).paths as Record<string, { post: { requestBody: { content: { "application/json": { schema: { properties: { actions: { items: { properties: { kind: { enum: string[] } } } } } } } } } } }>)["/api/v1/computer/run"]!;
    expect(kinds.post.requestBody.content["application/json"].schema.properties.actions.items.properties.kind.enum).toEqual([...ACTION_KINDS]);
  });

  it("the dashboard's generated client, the OpenAPI document and the chat's feature map carry it; no hand-written route serves it", () => {
    expect(readFileSync(join(ROOT, "web/src/api/generated.ts"), "utf8")).toContain('postJson<ComputerRunOutput & { error?: string }>("/api/v1/computer/run"');
    expect(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")).toContain('"operationId": "computer.run"');
    expect(readFeatureMap(REGISTRY, `${FEATURE_MAP_PREFIX}capabilities/computer.run`)).toMatchObject({ status: 200, value: { capability: { id: "computer.run", permission: "owner" } } });
    for (const f of readdirSync(join(ROOT, "src/ui"))) {
      if (f.endsWith(".ts")) expect(readFileSync(join(ROOT, "src/ui", f), "utf8"), f).not.toContain("/api/v1/computer");
    }
  });

  it("answers the plan without confirm, and runs on confirm, through the registry", async () => {
    const { store, computer } = await setup();
    const d = { store, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings: { computer } } as unknown as ServerDeps;
    const planned = await callWrite(REGISTRY, d, "computer.run", { actions: [{ kind: "screenshot" }] }, OWNER);
    expect(planned).toMatchObject({ status: 200, value: { status: "planned", plan: ["1. take a screenshot"] } });
    expect(computer!.calls).toEqual([]);
    const ran = await callWrite(REGISTRY, d, "computer.run", { actions: [{ kind: "screenshot" }], confirm: true }, OWNER);
    expect(ran).toMatchObject({ status: 200, value: { status: "done", observations: [{ step: 1, kind: "screenshot" }] } });
  });

  it("stops on a window naming a bank from the config's computer.banks, passed in the settings", async () => {
    const computer = new FakeComputer({ apps: [{ name: "Safari", front: true, window_title: "Acme Bank - accounts" }] });
    const { store } = await setup({ computer });
    const d = { store, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings: { computer, computer_banks: computerBanks({ computer: { banks: ["Acme Bank"] } }) } } as unknown as ServerDeps;
    const ran = await callWrite(REGISTRY, d, "computer.run", { actions: [{ kind: "screenshot" }], confirm: true }, OWNER);
    expect(ran).toMatchObject({ status: 200, value: { status: "stopped", reason: expect.stringContaining("Acme Bank") } });
    expect(computer.calls.filter((c) => c !== "listApps")).toEqual([]);
  });

  it("refuses with a bad action kind", async () => {
    const { store, computer } = await setup();
    const d = { store, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings: { computer } } as unknown as ServerDeps;
    expect((await callWrite(REGISTRY, d, "computer.run", { actions: [{ kind: "drag" }] }, OWNER)).status).toBe(400);
  });
});

describe("with no plugin selected", () => {
  it("the run loop refuses, naming plugins.computer", async () => {
    const { d } = await setup({ computer: null });
    expect(await runComputer(d, [{ kind: "screenshot" }], true)).toEqual({ status: 404, refused: NO_COMPUTER });
    expect(NO_COMPUTER).toContain("plugins.computer");
  });

  it("computer.run refuses with a reason that names plugins.computer", async () => {
    const { store } = await setup();
    for (const settings of [undefined, { computer: null }]) {
      const d = { store, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings } as unknown as ServerDeps;
      const r = await callWrite(REGISTRY, d, "computer.run", { actions: [{ kind: "screenshot" }], confirm: true }, OWNER);
      expect(r.status).toBe(404);
      expect((r.value as { error: string }).error).toContain("plugins.computer");
    }
  });
});

describe("the computer config block", () => {
  it("banks defaults to empty, and reads a list of names", () => {
    expect(computerBanks({})).toEqual([]);
    expect(computerBanks({ computer: {} })).toEqual([]);
    expect(computerBanks({ computer: { banks: ["Acme Bank", "Example Savings"] } })).toEqual(["Acme Bank", "Example Savings"]);
  });

  it("refuses banks that are not a list of names", () => {
    expect(() => computerBanks({ computer: { banks: "Acme Bank" } })).toThrow(/computer\.banks/);
    expect(() => computerBanks({ computer: { banks: [""] } })).toThrow(/computer\.banks/);
    expect(() => computerBanks({ computer: [] })).toThrow(/computer/);
  });
});

// Goal runs (design 05-computer-use): a goal in, one model-picked action per step, each through computer.run's guards,
// until done or the first cap on the injected Clock; the last scanned screenshot and one activity row stored once.

/** A model that answers each step from `picks` in order (an action, `done`, or a whole response), recording what it saw. */
class ScriptedModel implements LLMProvider {
  readonly requests: LLMRequest[] = [];
  constructor(private readonly picks: (Record<string, unknown> | LLMResponse | ((req: LLMRequest) => Record<string, unknown>))[], private readonly onCall?: () => void) {}
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.requests.push(req);
    this.onCall?.();
    const p = this.picks[Math.min(this.requests.length, this.picks.length) - 1]!;
    if ("stop_reason" in p) return p as LLMResponse;
    const pick = typeof p === "function" ? p(req) : p;
    return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, tool_calls: [{ id: `c${this.requests.length}`, name: GOAL_TOOL, arguments: JSON.stringify(pick) }] };
  }
}

async function goalSetup(llm: LLMProvider | null, opts: { computer?: FakeComputer; banks?: string[] } = {}) {
  const s = await setup({ computer: opts.computer ?? new FakeComputer(), ...(opts.banks && { banks: opts.banks }) });
  const d: ComputerGoalDeps = { ...s.d, llm, clock: s.clock };
  return { ...s, d };
}
const GOAL: ComputerGoal = { run_id: "cg_hw_1", goal: "open Notes", step_cap: GOAL_STEP_CAP, time_cap_ms: GOAL_TIME_CAP_MIN * 60_000, actor_id: OWNER };
const goalDone = (r: unknown) => r as ComputerGoalAnswer;

describe("a goal run", () => {
  it("defaults to 25 steps and 10 minutes, and the chat's computer_goal holds the same defaults", () => {
    expect([GOAL_STEP_CAP, GOAL_TIME_CAP_MIN]).toEqual([25, 10]);
    expect(GOAL_DEFAULT_CAPS).toEqual({ steps: GOAL_STEP_CAP, minutes: GOAL_TIME_CAP_MIN });
    expect(goalOfWords(["open Notes"])).toEqual({ goal: "open Notes", step_cap: 25, time_cap_min: 10 });
    expect(goalOfWords(["open Notes", "--steps", "5", "--minutes", "2"])).toEqual({ goal: "open Notes", step_cap: 5, time_cap_min: 2 });
    expect(goalOfWords(["open Notes", "--steps", "0"])).toHaveProperty("problem");
    expect(goalOfWords([" "])).toHaveProperty("problem");
  });

  it("runs one model-picked action per step and stops when the model says done", async () => {
    const llm = new ScriptedModel([{ kind: "focus_app", app: "Notes" }, { kind: "click", x: 10, y: 20 }, { kind: "done", note: "Notes is open" }]);
    const { d, computer } = await goalSetup(llm);
    const r = goalDone(await runComputerGoal(d, GOAL));
    expect(r).toEqual({ run_id: "cg_hw_1", status: "done", steps: ["1. bring Notes to the front", "2. click at (10, 20)"], reason: "Notes is open" });
    expect(computer!.actions()).toEqual(["screenshot", "focusApp Notes", "screenshot", "click 10,20 left", "screenshot"]);
    expect(llm.requests).toHaveLength(3);
    expect(llm.requests[0]!.tools!.map((t) => t.name)).toEqual([GOAL_TOOL]);
  });

  it("stops at the step cap with a reason", async () => {
    const llm = new ScriptedModel([{ kind: "click", x: 1, y: 1 }]);
    const { d, computer } = await goalSetup(llm);
    const r = goalDone(await runComputerGoal(d, { ...GOAL, step_cap: 3 }));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 4: the step cap of 3 steps was reached." });
    expect(computer!.actions().filter((a) => a.startsWith("click"))).toHaveLength(3);
  });

  it("stops at the time cap, timed by the injected Clock, before the late step's action runs", async () => {
    let clock: FakeClock | null = null;
    const llm = new ScriptedModel([{ kind: "click", x: 1, y: 1 }], () => clock!.advance(4 * 60_000));
    const s = await goalSetup(llm);
    clock = s.clock;
    const r = goalDone(await runComputerGoal(s.d, GOAL));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 3: the time cap of 10 minutes was reached." });
    expect(s.computer!.actions().filter((a) => a.startsWith("click"))).toHaveLength(2);
  });

  it("scans each screenshot on tool_result before the model sees it; a finding stops the run before the model is called", async () => {
    const llm = new ScriptedModel([{ kind: "done" }]);
    const { d, scanner } = await goalSetup(llm);
    await runComputerGoal(d, GOAL);
    expect(scanner.scans).toContainEqual({ channel: "tool_result", content: FAKE_PNG });
    expect(llm.requests[0]!.messages[0]!.images).toEqual([{ media_type: "image/png", data: FAKE_PNG }]);

    const leaky = new ScriptedModel([{ kind: "done" }]);
    const l = await goalSetup(leaky, { computer: new FakeComputer({ image: `iVBORw0KGgo+${SECRET}` }) });
    const r = goalDone(await runComputerGoal(l.d, GOAL));
    expect(r).toMatchObject({ status: "stopped", reason: "Step 1: the screenshot holds what looks like a secret (aws_access_key); the model was not shown it." });
    expect(leaky.requests).toEqual([]);
    expect(JSON.stringify(await l.store.getComputerGoal(GOAL.run_id))).not.toContain(SECRET);
  });

  it("runs each picked action through computer.run's guards: the skip list, the banks, the secret rule and the scan", async () => {
    const mail = await goalSetup(new ScriptedModel([{ kind: "click", x: 1, y: 1 }]), { computer: new FakeComputer({ apps: [{ name: "Mail", front: true, window_title: "Inbox" }] }) });
    expect(goalDone(await runComputerGoal(mail.d, GOAL))).toMatchObject({ status: "stopped", reason: "Step 1: Mail is in front, and computer use never acts on it (skip list)." });
    expect(mail.computer!.actions()).toEqual([]);

    const bank = await goalSetup(new ScriptedModel([{ kind: "click", x: 1, y: 1 }]), { banks: ["Acme Bank"], computer: new FakeComputer({ apps: [{ name: "Safari", front: true, window_title: "Acme Bank" }] }) });
    expect(goalDone(await runComputerGoal(bank.d, GOAL)).reason).toContain("names the bank Acme Bank");
    expect(bank.computer!.actions()).toEqual([]);

    const focus = await goalSetup(new ScriptedModel([{ kind: "focus_app", app: "Messages" }]));
    expect(goalDone(await runComputerGoal(focus.d, GOAL)).reason).toBe("Step 1: Messages is on the skip list, and computer use never brings it to the front.");

    const secret = await goalSetup(new ScriptedModel([{ kind: "type", text: `key ${SECRET}` }]));
    const r = goalDone(await runComputerGoal(secret.d, GOAL));
    expect(r.reason).toBe("Step 1: the text to type looks like a secret (aws_access_key); nothing was typed.");
    expect(secret.computer!.keystrokes).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("runs under the one run slot: queued while another run holds it, and the slot is released when it ends", async () => {
    const { d, store, computer } = await goalSetup(new ScriptedModel([{ kind: "done" }]));
    expect(await store.claimComputerRun({ run_id: "cr_other", lease_ms: 60_000 })).toBe(true);
    expect(await runComputerGoal(d, GOAL)).toMatchObject({ status: "queued", position: 0 });
    expect(computer!.calls).toEqual([]);
    await store.releaseComputerRun("cr_other");
    expect(goalDone(await runComputerGoal(d, { ...GOAL, run_id: "cg_hw_2" })).status).toBe("queued");
    await store.dropQueuedComputerRun(GOAL.run_id);
    await store.dropQueuedComputerRun("cg_hw_2");
    expect(goalDone(await runComputerGoal(d, GOAL)).status).toBe("done");
    expect(await store.claimComputerRun({ run_id: "cr_next", lease_ms: 60_000 })).toBe(true);
  });

  it("stops with a reason on an unknown action kind or no pick", async () => {
    const unknown = await goalSetup(new ScriptedModel([{ kind: "drag", x: 1, y: 1 }]));
    expect(goalDone(await runComputerGoal(unknown.d, GOAL))).toMatchObject({ status: "stopped", reason: 'Step 1: the model picked the unknown action "drag".' });
    expect(unknown.computer!.actions()).toEqual(["screenshot"]);
    const none = await goalSetup(new ScriptedModel([{ text: "hmm", stop_reason: "end", usage: { input_tokens: 0, output_tokens: 0, cost_usd: null } }]));
    expect(goalDone(await runComputerGoal(none.d, GOAL)).reason).toBe("Step 1: the model picked no action.");
  });

  it("stops with a reason and releases the slot when no model is available or the model fails", async () => {
    const missing = await goalSetup(null);
    expect(goalDone(await runComputerGoal(missing.d, GOAL))).toMatchObject({ status: "stopped", reason: "Step 1: no model is available (plugins.llm)." });
    expect(await missing.store.claimComputerRun({ run_id: "cr_next", lease_ms: 60_000 })).toBe(true);
    const failing: LLMProvider = { complete: async () => { throw new Error("no credential"); } };
    const f = await goalSetup(failing);
    expect(goalDone(await runComputerGoal(f.d, GOAL)).reason).toBe("Step 1: the model is not available: no credential.");
    expect(await f.store.claimComputerRun({ run_id: "cr_next", lease_ms: 60_000 })).toBe(true);
  });

  it("stores its last scanned screenshot and posts its result once as one activity row; a second finish adds nothing", async () => {
    const { d, store } = await goalSetup(new ScriptedModel([{ kind: "done", note: "reached" }]));
    await runComputerGoal(d, GOAL);
    expect(await store.getComputerGoal(GOAL.run_id)).toMatchObject({ run_id: GOAL.run_id, status: "done", reason: "reached", screenshot: { image: FAKE_PNG, width: 1440, height: 900 } });
    const rows = await store.listActivity({ kind: "computer_goal" });
    expect(rows.map((a) => [a.actor_id, a.subject, a.outcome, a.reason])).toEqual([[OWNER, GOAL.run_id, "done", "reached"]]);
    expect(await store.finishComputerGoal({ run_id: GOAL.run_id, goal: GOAL.goal, actor_id: OWNER, status: "stopped", reason: "again", screenshot: null })).toBe(false);
    expect(await store.listActivity({ kind: "computer_goal" })).toHaveLength(1);
    expect(await store.getComputerGoal(GOAL.run_id)).toMatchObject({ status: "done", reason: "reached" });
  });
});

describe("computer.goal in the API registry", () => {
  const cap = () => REGISTRY.capabilities.find((c) => c.id === "computer.goal")!;

  it("is a declared owner POST with no confirm field: it takes only a held write's id", () => {
    expect(cap()).toMatchObject({ area: "computer", method: "POST", permission: "owner", path: "/api/v1/computer/goal" });
    expect(Object.keys(cap().input.fields)).toEqual(["held_id"]);
    expect(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")).toContain('"operationId": "computer.goal"');
  });

  it("runs only the goal of a confirmed computer run held write, once", async () => {
    const { store, computer } = await setup();
    const llm = new ScriptedModel([{ kind: "done" }]);
    const d = { store, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings: { computer, ask: { llm } } } as unknown as ServerDeps;
    expect(await callWrite(REGISTRY, d, "computer.goal", { held_id: "hw_none" }, OWNER)).toMatchObject({ status: 404 });
    const { write } = await store.holdWrite({ key: "cg_t1", command: GOAL_COMMAND, args: ["open Notes", "--steps", "3", "--minutes", "1"], actor: "service:chat" as UserId, mode: "full" });
    expect(await callWrite(REGISTRY, d, "computer.goal", { held_id: write.id }, OWNER)).toMatchObject({ status: 409 });
    expect(computer!.calls).toEqual([]);
    expect(await store.answerHeldWrite({ id: write.id, from: "pending", to: "confirmed" })).toBe(true);
    expect(await callWrite(REGISTRY, d, "computer.goal", { held_id: write.id }, OWNER)).toMatchObject({ status: 200, value: { run_id: `cg_${write.id}`, status: "done" } });
    expect(await callWrite(REGISTRY, d, "computer.goal", { held_id: write.id }, OWNER)).toMatchObject({ status: 409 });
    expect(llm.requests).toHaveLength(1);
    const other = await store.holdWrite({ key: "tk_t1", command: "task add", args: ["milk"], actor: "service:chat" as UserId, mode: "ask_all" });
    await store.answerHeldWrite({ id: other.write.id, from: "pending", to: "confirmed" });
    expect(await callWrite(REGISTRY, d, "computer.goal", { held_id: other.write.id }, OWNER)).toMatchObject({ status: 400 });
  });
});

// The run's progress (owner feedback 2026-12-05: "what the computer use is doing should be printed out in the chat"):
// each step stored as it runs, in plain words with its screenshot, and read back through computer.progress and
// computer.screenshot by the held write's id.
describe("computer.progress and computer.screenshot", () => {
  const scanner = new PatternEgressScanner(async () => []);
  async function held(picks: ConstructorParameters<typeof ScriptedModel>[0], onCall?: () => void) {
    const { store, computer, clock } = await setup();
    const llm = new ScriptedModel(picks, onCall);
    const d = { store, scanner, clock, settings: { computer, ask: { llm } } } as unknown as ServerDeps;
    const { write } = await store.holdWrite({ key: "cg_t9", command: GOAL_COMMAND, args: ["load the extension"], actor: "service:chat" as UserId, mode: "full" });
    const read = async (id: string, input: Record<string, unknown>) => callCapability(REGISTRY, d, id, { held_id: write.id, ...input }, new Withholder(scanner));
    return { store, d, llm, clock, id: write.id, progress: () => read("computer.progress", {}), shot: (step?: number) => read("computer.screenshot", step === undefined ? {} : { step }) };
  }

  it("are declared owner GETs that take the held write's id", () => {
    for (const id of ["computer.progress", "computer.screenshot"]) {
      expect(REGISTRY.capabilities.find((c) => c.id === id)).toMatchObject({ area: "computer", method: "GET", permission: "owner" });
    }
    expect(readFileSync(join(ROOT, "web/src/api/generated.ts"), "utf8")).toContain("export const computerProgress");
  });

  it("answer the steps in order, in plain words with when each ran and its screenshot, then the end state", async () => {
    const h = await held([
      { kind: "click", x: 10, y: 20, target: "the Load unpacked button" },
      { kind: "type", text: "chrome://extensions", target: "the address bar" },
      { kind: "key", keys: "return" },
      { kind: "done", note: "The extension is loaded." },
    ], () => undefined);
    expect(await h.progress()).toMatchObject({ status: 200, value: { status: "waiting", steps: [], result: null } });
    await h.store.answerHeldWrite({ id: h.id, from: "pending", to: "confirmed" });
    expect(await callWrite(REGISTRY, h.d, "computer.goal", { held_id: h.id }, OWNER)).toMatchObject({ status: 200 });
    const p = await h.progress();
    expect(p).toMatchObject({ status: 200, value: { status: "done", result: "The extension is loaded.", end_screenshot: true } });
    const steps = (p.value as { steps: { step: number; at: string; words: string; screenshot: boolean }[] }).steps;
    expect(steps.map((s) => [s.step, s.words, s.screenshot, s.at])).toEqual([
      [1, "Clicked the Load unpacked button", true, T0],
      [2, 'Typed "chrome://extensions" into the address bar', true, T0],
      [3, "Pressed return", true, T0],
    ]);
    expect(await h.shot(2)).toMatchObject({ status: 200, value: { image: FAKE_PNG, width: 1440, height: 900 } });
    expect(await h.shot()).toMatchObject({ status: 200, value: { image: FAKE_PNG } });
    expect(await h.shot(9)).toMatchObject({ status: 404 });
  });

  it("is running while the run holds the slot, and a stopped run ends failed with its reason", async () => {
    let seen: unknown;
    const h = await held([{ kind: "click", x: 1, y: 1 }], () => undefined);
    await h.store.answerHeldWrite({ id: h.id, from: "pending", to: "confirmed" });
    const llm = h.llm as unknown as { complete: (r: LLMRequest) => Promise<LLMResponse> };
    const complete = llm.complete.bind(llm);
    llm.complete = async (r) => {
      seen ??= (await h.progress()).value;
      return complete(r);
    };
    await runComputerGoal({ computer: new FakeComputer(), store: h.store, scanner, llm: h.llm, clock: h.clock }, { ...GOAL, run_id: `cg_${h.id}`, step_cap: 2 });
    expect(seen).toMatchObject({ status: "running", steps: [] });
    expect((await h.progress()).value).toMatchObject({ status: "failed", result: "Step 3: the step cap of 2 steps was reached.", steps: [{ step: 1, words: "Clicked at (1, 1)" }, { step: 2 }] });
  });

  it("never shows typed text the model marks sensitive, nor stores it", async () => {
    const PASSWORD = "correct horse battery staple";
    const h = await held([{ kind: "type", text: PASSWORD, sensitive: true, target: "the password field" }, { kind: "done" }], () => undefined);
    await h.store.answerHeldWrite({ id: h.id, from: "pending", to: "confirmed" });
    await callWrite(REGISTRY, h.d, "computer.goal", { held_id: h.id }, OWNER);
    const p = await h.progress();
    expect((p.value as { steps: { words: string }[] }).steps.map((s) => s.words)).toEqual(["Typed hidden text into the password field"]);
    expect(JSON.stringify(p.value)).not.toContain(PASSWORD);
    expect(JSON.stringify(await h.store.listComputerGoalSteps(`cg_${h.id}`))).not.toContain(PASSWORD);
    expect(stepWords({ kind: "type", text: PASSWORD }, { sensitive: true })).toBe("Typed hidden text");
  });

  it("a cancelled held write reads cancelled; an unknown or other held write is refused", async () => {
    const h = await held([{ kind: "done" }]);
    await h.store.answerHeldWrite({ id: h.id, from: "pending", to: "refused" });
    expect((await h.progress()).value).toEqual({ status: "cancelled", steps: [], result: NOT_RUN, end_screenshot: false });
    const other = await h.store.holdWrite({ key: "tk_t9", command: "task add", args: ["milk"], actor: "service:chat" as UserId, mode: "ask_all" });
    expect(await callCapability(REGISTRY, h.d, "computer.progress", { held_id: other.write.id }, new Withholder(scanner))).toMatchObject({ status: 400 });
    expect(await callCapability(REGISTRY, h.d, "computer.progress", { held_id: "hw_none" }, new Withholder(scanner))).toMatchObject({ status: 404 });
  });
});
