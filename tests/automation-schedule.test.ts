// Save as schedule (design 08-schedules-actions, phase 2 of local-task-tk_e51d0a15): the confirm card's fourth button,
// automation.run's answer save_schedule, stores one schedule of action kind automation through the store's addSchedule,
// its steps in its settings. Each due occurrence holds the steps as one pending held write keyed on the occurrence and
// posts the confirm card; nothing runs before its own Confirm, which hands exactly the stored steps to the step
// browser's run. With the owner's chat down the card is logged and the held write stays to answer. The CLI and the HTTP schedule
// writes refuse the kind. A fake step browser and a fake chat: no live model or remote service.

import { describe, expect, it } from "vitest";
import { automationCapabilities, type AutomationWiring } from "../src/api/capabilities/automation.js";
import { DECLARATIONS, REGISTRY } from "../src/api/index.js";
import { buildRegistry, callWrite } from "../src/api/registry.js";
import { holdOccurrenceAutomation } from "../src/controller/units/routines/automation-hold.js";
import { automationAction } from "../src/controller/units/schedule/plugins/automation/automation-action.js";
import type { ActionPorts } from "../src/controller/units/schedule/plugins/ports.js";
import { runDueSchedules } from "../src/core/schedule.js";
import { nextDue } from "../src/core/schedule-cadence.js";
import { machineZone } from "../src/core/schedule-draft.js";
import type { Timestamp, UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { occurrenceSourceId } from "../src/impl/schedule-action/routed-action.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { Logger } from "../src/shared/log.js";
import type { AutomationChat, AutomationPost, AutomationStep } from "../src/shared/step-browser.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { AUTOMATION_CAPABILITY, AUTOMATION_COMMAND, confirmCard, NO_AUTOMATION_CHAT } from "../src/shared/step-browser.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { FakeStepBrowser } from "./helpers/fakes/step-browser.js";
import { ADD, setup as cliSetup } from "./helpers/schedule-cli.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner@example.com" as UserId;

const STEPS: AutomationStep[] = [
  { action: "click", role: "link", name: "Invoices", url: "https://billing.example.com/" },
  { action: "input", role: "textbox", name: "Month", url: "https://billing.example.com/invoices" },
  { action: "submit", role: "button", name: "Download", url: "https://billing.example.com/invoices" },
];
const MONTH = [{ step: 2, value: "November" }];

/**
 * A store with one held `automation run` of STEPS, a registry whose automation.run plays on a fake step browser and
 * posts to a fake chat, the store's addSchedule calls, and an occurrence runner for the automation route.
 */
async function harness(o: { refuseSchedule?: boolean } = {}) {
  const clock = new FakeClock("2026-12-04T12:00:00.000Z");
  const { store: raw } = await newStore(clock);
  await raw.claimOwner(OWNER);
  const added: unknown[] = [];
  const store = new Proxy(raw, {
    get(t, k, r) {
      if (k === "addSchedule") {
        return async (s: Parameters<FactoryStore["addSchedule"]>[0]) => {
          added.push(s);
          if (o.refuseSchedule) throw new Error("the store is read-only");
          return t.addSchedule(s);
        };
      }
      const v = Reflect.get(t, k, r);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as FactoryStore;
  const { write } = await store.holdWrite({ key: "automation:sg_1", command: AUTOMATION_COMMAND, args: STEPS.map((s) => JSON.stringify(s)), actor: OWNER, mode: "ask_all" });
  const browser = new FakeStepBrowser();
  const posts: AutomationPost[] = [];
  const chat: AutomationChat = { post: async (p) => (posts.push(p), { created: true }) };
  const wiring: AutomationWiring = { browser: async () => browser, chat: async () => chat, activitySource: () => true };
  const registry = buildRegistry([...DECLARATIONS.filter((d) => d.id !== AUTOMATION_CAPABILITY), ...automationCapabilities(wiring)]);
  const d = { store, scanner: cleanScanner, clock };
  const answer = (id: string, input: Record<string, unknown>) => callWrite(registry, d, AUTOMATION_CAPABILITY, { id, ...input }, OWNER);
  const status = async (id: string) => (await store.getHeldWrite(id))!.status;
  const warned: string[] = [];
  const log: Logger = { ...silent, warn: (m: string) => void warned.push(m) };
  const recorded: string[] = [];
  /** Runs the automation route for `schedule_id`'s occurrence at `at`, posting to `to` (the fake chat unless given). */
  const occur = async (schedule_id: string, at: string, to: AutomationChat = chat) => {
    const s = (await store.listSchedules()).find((x) => x.id === schedule_id)!;
    const ports: ActionPorts = {
      occurrence_id: occurrenceSourceId(s.id, at),
      fileItem: async () => { throw new Error("files no item"); },
      ask: async () => { throw new Error("asks no agent"); },
      record: async (r) => void recorded.push(r.output),
      knownItems: async () => [],
      addNote: async () => { throw new Error("adds no note"); },
    };
    await automationAction((x) => holdOccurrenceAutomation({ store, scanner: cleanScanner, log }, to, x))({ id: s.id, title: s.title, settings: s.action!.settings }, at, ports);
    return (await store.listHeldWrites(100)).find((h) => h.key === `automation:${ports.occurrence_id}`);
  };
  return { clock, store, held: write, browser, posts, answer, status, added, occur, warned, recorded };
}

describe("Save as schedule: the confirm card's fourth button", () => {
  it("is on the card, on automation.run, answering save_schedule; no new capability", () => {
    const card = confirmCard({ id: "hw_1", args: STEPS.map((s) => JSON.stringify(s)) }, "Download the invoice");
    expect(card.buttons.map((b) => b.label)).toContain("Save as schedule");
    expect(card.buttons.find((b) => b.label === "Save as schedule")).toEqual({ label: "Save as schedule", capability: AUTOMATION_CAPABILITY, input: { id: "hw_1", answer: "save_schedule" } });
    expect(REGISTRY.capabilities.filter((c) => c.area === "automation").map((c) => c.id)).toEqual([AUTOMATION_CAPABILITY]);
  });

  it("stores one automation schedule through addSchedule: ID automation-<held write id>, the steps in its settings, daily 09:00 in the machine's zone, first due at its next slot", async () => {
    const h = await harness();
    expect(await h.answer(h.held.id, { answer: "save_schedule" })).toMatchObject({ status: 200, value: { state: "scheduled", schedule_id: `automation-${h.held.id}` } });
    expect(h.added).toHaveLength(1);
    const s = (await h.store.listSchedules()).find((x) => x.id === `automation-${h.held.id}`)!;
    const cadence = { kind: "daily", spec: "09:00" } as const;
    expect(s).toMatchObject({ cadence, zone: machineZone(), created_by: OWNER, action: { kind: "automation", settings: { steps: STEPS } } });
    expect(s.next_due_at).toBe(nextDue(cadence, machineZone(), h.clock.now(), h.clock.now())!.toISOString());
    expect(await h.status(h.held.id)).toBe("confirmed");
    expect([h.browser.runs, h.posts]).toEqual([[], []]);
  });

  it("a second save_schedule on the same card answers 409 and stores nothing", async () => {
    const h = await harness();
    await h.answer(h.held.id, { answer: "save_schedule" });
    const before = await h.store.listSchedules();
    expect(await h.answer(h.held.id, { answer: "save_schedule" })).toMatchObject({ status: 409 });
    expect(h.added).toHaveLength(1);
    expect(await h.store.listSchedules()).toEqual(before);
  });

  it("when the schedule store refuses, answers 409 and the held write goes back to refused, as save_task does", async () => {
    const h = await harness({ refuseSchedule: true });
    expect(await h.answer(h.held.id, { answer: "save_schedule" })).toMatchObject({ status: 409 });
    expect(await h.status(h.held.id)).toBe("refused");
    expect((await h.store.listSchedules()).filter((s) => s.action?.kind === "automation")).toEqual([]);
  });
});

describe("each due occurrence holds the steps and posts the confirm card", () => {
  it("holds them as one pending held write keyed on the occurrence, posts its card and runs no step", async () => {
    const h = await harness();
    await h.answer(h.held.id, { answer: "save_schedule" });
    const id = `automation-${h.held.id}`;
    const due = (await h.store.listSchedules()).find((s) => s.id === id)!.next_due_at!;
    h.clock.set(new Date(due));
    expect((await runDueSchedules(h.store, h.clock.now())).fired.map((r) => [r.schedule_id, r.occurrence_at])).toContainEqual([id, due]);
    const occ = await h.occur(id, due);
    expect(occ).toMatchObject({ key: `automation:${occurrenceSourceId(id, due)}`, command: AUTOMATION_COMMAND, status: "pending", actor: "system:schedule", args: STEPS.map((s) => JSON.stringify(s)) });
    expect(h.posts.map((p) => p.key)).toEqual([`automation:${occ!.id}:card`]);
    expect(h.posts[0]!.buttons.map((b) => b.input)).toContainEqual({ id: occ!.id, answer: "confirm" });
    expect(h.browser.runs).toEqual([]);
    // Run twice for the same occurrence: still one held write.
    await h.occur(id, due);
    expect((await h.store.listHeldWrites(100)).filter((w) => w.key === `automation:${occurrenceSourceId(id, due)}`)).toHaveLength(1);
  });

  it("each occurrence's card waits for Confirm: automation.run confirm hands exactly the stored steps to the step browser's run", async () => {
    const h = await harness();
    await h.answer(h.held.id, { answer: "save_schedule" });
    const id = `automation-${h.held.id}`;
    const due = (await h.store.listSchedules()).find((s) => s.id === id)!.next_due_at!;
    const occ = (await h.occur(id, due))!;
    expect(h.browser.runs).toEqual([]);
    const out = await h.answer(occ.id, { answer: "confirm", values: MONTH });
    expect(out).toMatchObject({ status: 200, value: { state: "running" } });
    expect(h.browser.runs).toEqual([{ run_id: (out.value as { run_id: string }).run_id, steps: STEPS, values: MONTH }]);
    expect(await h.status(occ.id)).toBe("confirmed");
  });

  it("a schedule whose settings hold no step holds nothing and fails its run with the reason", async () => {
    const h = await harness();
    await h.store.addSchedule({ id: "automation-empty", title: "Empty", cadence: { kind: "daily", spec: "09:00" }, zone: "UTC", created_by: OWNER, created_at: h.clock.now().toISOString() as Timestamp, next_due_at: null, action: { kind: "automation", settings: {} } });
    await expect(h.occur("automation-empty", "2026-12-05T09:00:00.000Z")).rejects.toThrow(/no steps/);
    expect(h.browser.runs).toEqual([]);
  });
});

describe("with the owner's chat down", () => {
  it("an occurrence's card is logged, its held write stays pending, and automation.run still answers it", async () => {
    const h = await harness();
    await h.answer(h.held.id, { answer: "save_schedule" });
    const id = `automation-${h.held.id}`;
    const due = (await h.store.listSchedules()).find((s) => s.id === id)!.next_due_at!;
    const occ = (await h.occur(id, due, NO_AUTOMATION_CHAT))!;
    expect(h.warned).toContainEqual(expect.stringContaining("the owner's chat is down"));
    expect(h.recorded.at(-1)).toContain("the owner's chat is down");
    expect(await h.status(occ.id)).toBe("pending");
    expect(h.browser.runs).toEqual([]);
    expect(await h.answer(occ.id, { answer: "confirm", values: MONTH })).toMatchObject({ status: 200, value: { state: "running" } });
  });
});

describe("the CLI and the HTTP schedule writes refuse action automation", () => {
  const UNKNOWN = 'unknown action kind "automation"';

  it("schedule add and schedule edit in the CLI refuse it with the unknown-kind problem, storing nothing", async () => {
    const { store, cli } = await cliSetup();
    const add = await cli(ADD.map((w, i) => (ADD[i - 1] === "--action" ? "automation" : w)));
    expect(add.code).toBe(1);
    expect(add.lines[0]).toContain(UNKNOWN);
    expect(await store.listSchedules()).toEqual([]);
    await cli(ADD);
    const before = await store.listSchedules();
    const edit = await cli(["edit", "sch_fb", "--action", "automation"]);
    expect(edit.code).toBe(1);
    expect(edit.lines[0]).toContain(UNKNOWN);
    expect(await store.listSchedules()).toEqual(before);
  });

  it("POST /api/v1/schedules/add and /edit refuse it with the unknown-kind problem, storing nothing", async () => {
    const clock = new FakeClock("2026-11-22T12:00:00.000Z");
    const { store } = await newStore(clock);
    await store.claimOwner(OWNER);
    const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
    const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses };
    const send = async (verb: string, body: unknown) => {
      const r = await respond(d, { method: "POST", url: `/api/v1/schedules/${verb}`, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify(body) });
      return { status: r.status, body: r.body };
    };
    const base = { id: "sch_a", title: "Invoices", cadence: "daily", spec: "09:00", zone: "Asia/Seoul" };
    const add = await send("add", { ...base, action: "automation" });
    expect(add.status).toBeGreaterThanOrEqual(400);
    expect(add.body).toContain(UNKNOWN.replace(/"/g, '\\"'));
    expect(await store.listSchedules()).toEqual([]);
    expect((await send("add", { ...base, action: "build" })).status).toBe(200);
    const before = await store.listSchedules();
    const edit = await send("edit", { id: "sch_a", action: "automation" });
    expect(edit.status).toBeGreaterThanOrEqual(400);
    expect(edit.body).toContain(UNKNOWN.replace(/"/g, '\\"'));
    expect(await store.listSchedules()).toEqual(before);
  });
});
