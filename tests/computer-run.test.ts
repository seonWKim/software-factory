import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { FEATURE_MAP_PREFIX, readFeatureMap } from "../src/api/feature-map.js";
import { callWrite, openApi } from "../src/api/registry.js";
import { ACTION_KINDS, type ComputerAction, type ComputerRunAnswer, type ComputerRunDeps, NO_COMPUTER, SKIP_APPS, computerBanks, runComputer } from "../src/computer/computer-run.js";
import type { UserId } from "../src/core/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { EgressChannel, EgressScanner } from "../src/interfaces/egress-scanner.js";
import type { ServerDeps } from "../src/ui/server.js";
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

  it("refuses a run with 409 while another holds the slot, and runs nothing", async () => {
    const { d, store, computer } = await setup();
    expect(await store.claimComputerRun({ run_id: "cr_other", lease_ms: 60_000 })).toBe(true);
    expect(await runComputer(d, [{ kind: "screenshot" }], true)).toMatchObject({ status: 409, refused: expect.stringMatching(/only one runs at a time/) });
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
