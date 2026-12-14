// The suggest schedule action (design 08-schedules-actions, phase 2 of 3 of local-task-tk_022dfa9e): with an
// activity source enabled it reads the last `suggestions_window_days` days of events, passes them and the earlier
// suggestions with their answers to one model call through the LLM provider compose binds, and writes at most
// `suggestions_max_per_run` suggestions, leaving out any whose title matches one dismissed in the last 30 days. With
// no source enabled it calls no model and writes nothing. A real in-memory store; the model is a fake LLMProvider.

import { describe, expect, it } from "vitest";
import type { ActionPorts, ActionSchedule } from "../src/controller/units/schedule/plugins/ports.js";
import { readFile } from "node:fs/promises";
import { DISMISS_WINDOW_DAYS, FLOW_GAP_MS, SUGGEST_PROMPT, SUGGEST_SCHEMA, flowsOf, suggestAction } from "../src/controller/units/schedule/plugins/suggest/suggest-action.js";
import { suggestDeps } from "../src/controller/units/schedule/plugins/suggest/suggest-deps.js";
import { SETTABLE_DEFAULTS, parseSettable } from "../src/core/settings.js";
import { scheduleActionOf } from "../src/core/schedule.js";
import type { Timestamp, UserId } from "../src/shared/types.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";

const NOW = "2026-12-04T09:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString() as Timestamp;
const ME = "local:owner" as UserId;
const SCHEDULE: ActionSchedule = { id: "sch_s", title: "Suggest from my day", settings: {} };
const PROMPT = "You suggest things.";

async function newStore(opts: { source?: "on" | "off" | "none" } = {}) {
  const clock = new FakeClock(NOW);
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  if ((opts.source ?? "on") !== "none") {
    await store.pairActivitySource("chrome", "hash");
    if (opts.source === "off") await store.setActivitySourceEnabled("chrome", false);
  }
  return { clock, store };
}

const event = (host: string, title: string, at: Timestamp) => ({ source: "chrome", host, url: `https://${host}/`, title, at });
const MIN = 60_000;
/** A page step `minutes` after `start`. */
const step = (start: Timestamp, minutes: number, name: string, order = 0) =>
  ({ source: "chrome", url: "https://ci.example/build", at: new Date(Date.parse(start) + minutes * MIN).toISOString() as Timestamp, action: "click" as const, role: "button", name, order });

/** A fake LLMProvider: answers with `suggestions` and records each request. */
function fakeModel(suggestions: readonly { title: string; kind?: string }[] = []) {
  const calls: LLMRequest[] = [];
  const llm: LLMProvider = {
    async complete(req) {
      calls.push(req);
      const parsed = { suggestions: suggestions.map((s) => ({ kind: s.kind ?? "automate", title: s.title, body: `About ${s.title}.`, evidence: "[1]", proposed_action: "Add a schedule." })) };
      return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 300, output_tokens: 200, cost_usd: 0.01 } };
    },
  };
  return { llm, calls };
}

function ports() {
  const records: { output: string; tokens: number; cost_usd: number | null }[] = [];
  const p: ActionPorts = {
    occurrence_id: `schedule-sch_s-${NOW}`,
    fileItem: async () => { throw new Error("a suggest run files no item"); },
    ask: async () => { throw new Error("a suggest run calls no agent"); },
    record: async (r) => void records.push(r),
    knownItems: async () => [],
    addNote: async () => { throw new Error("adds no note"); },
  };
  return { records, p };
}

function route(store: SqlFactoryStore, llm: LLMProvider | null, values: Partial<{ suggestions_max_per_run: number; suggestions_window_days: number }> = {}) {
  const settings = () => ({ suggestions_max_per_run: SETTABLE_DEFAULTS.suggestions_max_per_run as number, suggestions_window_days: SETTABLE_DEFAULTS.suggestions_window_days as number, ...values });
  return suggestAction(suggestDeps({ store, llm, scanner: new PatternEgressScanner(async () => ["sk-SECRET-123"]), settings, prompt: async () => PROMPT }));
}

const message = (req: LLMRequest) => req.messages[0]!.content;
const titles = async (store: SqlFactoryStore) => (await store.listSuggestions(100)).map((s) => s.title).reverse();

describe("the suggest schedule action", () => {
  it("reads at most the last suggestions_window_days days of events (default 7)", async () => {
    expect(SETTABLE_DEFAULTS.suggestions_window_days).toBe(7);
    const { store } = await newStore();
    await store.addActivityEvents([event("old.example", "Eight days ago", ago(8)), event("recent.example", "Six days ago", ago(6)), event("today.example", "This morning", ago(0.1))]);
    const m = fakeModel([{ title: "Open the dashboard" }]);
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    expect(m.calls).toHaveLength(1);
    expect(message(m.calls[0]!)).toContain("Six days ago");
    expect(message(m.calls[0]!)).toContain("This morning");
    expect(message(m.calls[0]!)).not.toContain("Eight days ago");

    const narrow = fakeModel();
    await route(store, narrow.llm, { suggestions_window_days: 1 })(SCHEDULE, NOW, ports().p);
    expect(message(narrow.calls[0]!)).toContain("This morning");
    expect(message(narrow.calls[0]!)).not.toContain("Six days ago");
    await store.close();
  });

  it("writes at most suggestions_max_per_run suggestions per run (default 5), in the model's order", async () => {
    expect(SETTABLE_DEFAULTS.suggestions_max_per_run).toBe(5);
    const { store } = await newStore();
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const seven = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"].map((title) => ({ title }));
    const { records, p } = ports();
    await route(store, fakeModel(seven).llm)(SCHEDULE, NOW, p);
    expect(await titles(store)).toEqual(["One", "Two", "Three", "Four", "Five"]);
    expect(JSON.parse(records[0]!.output).unwritten).toEqual([{ title: "Six", reason: "over_cap" }, { title: "Seven", reason: "over_cap" }]);

    const { store: other } = await newStore();
    await other.addActivityEvents([event("ci.example", "Build", ago(1))]);
    await route(other, fakeModel(seven).llm, { suggestions_max_per_run: 2 })(SCHEDULE, NOW, ports().p);
    expect(await titles(other)).toEqual(["One", "Two"]);
    await store.close();
    await other.close();
  });

  it("makes its model call through the LLM provider compose binds (a fake here): one plain call with the prompt and schema, its tokens on the run", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const m = fakeModel([{ title: "Watch the build" }]);
    const { records, p } = ports();
    await route(store, m.llm)(SCHEDULE, NOW, p);
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]).toMatchObject({ system: PROMPT, output_schema: SUGGEST_SCHEMA, messages: [{ role: "user" }] });
    expect(m.calls[0]!.tools).toBeUndefined();
    expect(records).toEqual([expect.objectContaining({ tokens: 500, cost_usd: 0.01 })]);
    expect((await store.listSuggestions(10))[0]).toMatchObject({ title: "Watch the build", kind: "automate", state: "new" });
    await store.close();
  });

  it("passes earlier suggestions and their answers to the model", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const kept = await store.insertSuggestion({ kind: "automate", title: "Check CI each morning", body: "b", evidence: "e", proposed_action: "a" });
    const dropped = await store.insertSuggestion({ kind: "link", title: "Link the calendar", body: "b", evidence: "e", proposed_action: "a" });
    await store.insertSuggestion({ kind: "feedback", title: "Take a break", body: "b", evidence: "e", proposed_action: "a" });
    await store.answerSuggestion({ id: kept.id, answer: "accept", reason: "saves me time", by: ME });
    await store.answerSuggestion({ id: dropped.id, answer: "dismiss", reason: "I have no calendar", by: ME });
    const m = fakeModel();
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    const sent = message(m.calls[0]!);
    expect(sent).toMatch(/"Check CI each morning" \(automate, [^)]+\): accepted, reason: saves me time/);
    expect(sent).toMatch(/"Link the calendar" \(link, [^)]+\): dismissed, reason: I have no calendar/);
    expect(sent).toMatch(/"Take a break" \(feedback, [^)]+\): new/);
    await store.close();
  });

  it("does not write a suggestion whose title matches one dismissed in the last 30 days", async () => {
    expect(DISMISS_WINDOW_DAYS).toBe(30);
    const { store, clock } = await newStore();
    clock.advance(-40 * DAY);
    const long = await store.insertSuggestion({ kind: "automate", title: "Old idea", body: "b", evidence: "e", proposed_action: "a" });
    await store.answerSuggestion({ id: long.id, answer: "dismiss", reason: null, by: ME }); // dismissed 40 days ago
    clock.advance(30 * DAY);
    const recent = await store.insertSuggestion({ kind: "automate", title: "Check CI each morning", body: "b", evidence: "e", proposed_action: "a" });
    await store.answerSuggestion({ id: recent.id, answer: "dismiss", reason: "no", by: ME }); // dismissed 10 days ago
    clock.advance(10 * DAY);
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const { records, p } = ports();
    await route(store, fakeModel([{ title: "check  CI each Morning" }, { title: "Old idea" }, { title: "Fresh idea" }]).llm)(SCHEDULE, NOW, p);
    const fresh = (await store.listSuggestions(100)).filter((s) => s.state === "new").map((s) => s.title);
    expect(fresh.sort()).toEqual(["Fresh idea", "Old idea"]);
    expect(JSON.parse(records[0]!.output).unwritten).toEqual([{ title: "check  CI each Morning", reason: "dismissed" }]);
    await store.close();
  });

  it("with no activity source enabled writes nothing and makes no model call", async () => {
    for (const source of ["none", "off"] as const) {
      const { store } = await newStore({ source });
      await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
      const m = fakeModel([{ title: "Watch the build" }]);
      const { records, p } = ports();
      await route(store, m.llm)(SCHEDULE, NOW, p);
      expect(m.calls, source).toEqual([]);
      expect(await store.listSuggestions(10), source).toEqual([]);
      expect(records, source).toEqual([expect.objectContaining({ tokens: 0, cost_usd: null })]);
      expect(records[0]!.output).toMatch(/no activity source is enabled/);
      await store.close();
    }
  });

  it("leaves out an event the egress scanner flags, and a run with no events left calls no model", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([event("leak.example", "token sk-SECRET-123", ago(1))]);
    const m = fakeModel([{ title: "Anything" }]);
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    expect(m.calls).toEqual([]);
    expect(await store.listSuggestions(10)).toEqual([]);
    await store.close();
  });

  it("groups the window's page steps by time into flows: more than 5 minutes without a step starts a new flow", async () => {
    expect(FLOW_GAP_MS).toBe(5 * MIN);
    const start = ago(1);
    // Stored out of order; the 5-minute gap exactly stays in the flow, 6 minutes starts a new one.
    const steps = [step(start, 11, "Deploy"), step(start, 0, "Open build"), step(start, 5, "Rerun"), step(start, 5, "Confirm", 1)];
    expect(flowsOf(steps).map((f) => f.map((s) => s.name))).toEqual([["Open build", "Rerun", "Confirm"], ["Deploy"]]);
    expect(flowsOf([])).toEqual([]);
  });

  it("reads the window's stored page steps and lists each flow with its steps numbered in order", async () => {
    const { store } = await newStore();
    const start = ago(1);
    await store.addFlowSteps([step(ago(8), 0, "Too old"), step(start, 20, "Deploy"), step(start, 0, "Open build"), step(start, 3, "Rerun")]);
    const m = fakeModel([{ title: "Rerun and deploy" }]);
    const { records, p } = ports();
    await route(store, m.llm)(SCHEDULE, NOW, p);
    expect(m.calls).toHaveLength(1);
    const sent = message(m.calls[0]!);
    expect(sent).not.toContain("Too old");
    const flows = sent.slice(sent.indexOf("<flows>"), sent.indexOf("</flows>"));
    const lines = flows.split("\n").filter((l) => /^Flow \d|^ +\d+\./.test(l)).map((l) => l.replace(/ \d{4}-\S+/g, "").trim());
    expect(lines).toEqual([
      expect.stringMatching(/^Flow 1 \(2 steps/), '1. click button "Open build" on https://ci.example/build', '2. click button "Rerun" on https://ci.example/build',
      expect.stringMatching(/^Flow 2 \(1 steps/), '1. click button "Deploy" on https://ci.example/build',
    ]);
    expect(sent).toMatch(/<events>\n\(none\)\n<\/events>/);
    expect(JSON.parse(records[0]!.output)).toMatchObject({ events: 0, steps: 3 });
    expect(await titles(store)).toEqual(["Rerun and deploy"]);
    await store.close();
  });

  it("leaves out a page step the egress scanner flags", async () => {
    const { store } = await newStore();
    const start = ago(1);
    await store.addFlowSteps([step(start, 0, "Open build"), step(start, 1, "Paste sk-SECRET-123")]);
    const m = fakeModel();
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    const sent = message(m.calls[0]!);
    expect(sent).toContain('"Open build"');
    expect(sent).not.toContain("SECRET");

    const { store: flagged } = await newStore();
    await flagged.addFlowSteps([step(start, 0, "Paste sk-SECRET-123")]);
    const none = fakeModel([{ title: "Anything" }]);
    await route(flagged, none.llm)(SCHEDULE, NOW, ports().p);
    expect(none.calls).toEqual([]);
    expect(await flagged.listSuggestions(10)).toEqual([]);
    await store.close();
    await flagged.close();
  });

  it("with no events and no page steps in the window makes no model call and writes nothing", async () => {
    const { store } = await newStore();
    await store.addFlowSteps([step(ago(9), 0, "Too old")]);
    const m = fakeModel([{ title: "Anything" }]);
    const { records, p } = ports();
    await route(store, m.llm)(SCHEDULE, NOW, p);
    expect(m.calls).toEqual([]);
    expect(await store.listSuggestions(10)).toEqual([]);
    expect(records).toEqual([expect.objectContaining({ tokens: 0, cost_usd: null })]);
    expect(records[0]!.output).toMatch(/no activity events or page steps/);
    await store.close();
  });

  it("the prompt asks that a proposed automation name a flow's steps in their order", async () => {
    const prompt = await readFile(SUGGEST_PROMPT, "utf8");
    expect(prompt).toMatch(/names that flow's steps in their order/);
  });

  it("writes each of the six kinds with its proposed object as JSON text, and an unknown kind as feedback; the prompt names every kind", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const proposed = { default: "Open with a summary", exception: "", scope: "chat" };
    const parsed = { suggestions: [...SUGGEST_SCHEMA.properties.suggestions.items.properties.kind.enum, "bogus"].map((kind) => ({ kind, title: `T ${kind}`, body: "One sentence.", evidence: "[1]", proposed })) };
    const llm: LLMProvider = { async complete() { return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } }; } };
    await route(store, llm, { suggestions_max_per_run: 10 })(SCHEDULE, NOW, ports().p);
    const stored = (await store.listSuggestions(100)).reverse();
    expect(stored.map((x) => x.kind)).toEqual(["feedback", "link", "skill", "plugin", "automate", "rule", "feedback"]);
    expect(stored.every((x) => JSON.parse(x.proposed_action).scope === "chat")).toBe(true);
    const prompt = await readFile(SUGGEST_PROMPT, "utf8");
    for (const kind of ["automate", "rule", "skill", "plugin", "feedback", "link"]) expect(prompt).toContain(`\`"${kind}"\``);
  });

  it("a second run of an occurrence writes no title twice", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([event("ci.example", "Build", ago(1))]);
    const m = fakeModel([{ title: "Watch the build" }]);
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    await route(store, m.llm)(SCHEDULE, NOW, ports().p);
    expect(await titles(store)).toEqual(["Watch the build"]);
    await store.close();
  });

  it("is added through schedule add's word suggest, with no body", () => {
    expect(scheduleActionOf("suggest", undefined)).toEqual({ kind: "suggest", settings: {} });
    expect(scheduleActionOf("suggest", "do this")).toEqual({ problem: expect.stringMatching(/takes no body/) });
  });

  it("both settings are positive integers set at runtime", () => {
    expect(parseSettable("suggestions_max_per_run", 3)).toBe(3);
    expect(parseSettable("suggestions_window_days", 14)).toBe(14);
    for (const bad of [0, -1, 2.5, "3"]) expect(() => parseSettable("suggestions_window_days", bad)).toThrow(/positive integer/);
  });
});
