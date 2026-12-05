// Suggest golden cases (design 08-suggestions): the export turns each answered suggestion (accepted or dismissed) whose
// window has input into one local case under <state dir>/golden/suggest, with no page content, egress-scanned first; the
// replay sends each case through a base and a head prompt (one model call per case and side), scores accepted kept and
// dismissed repeated, and applies compareRates and GOLDEN_MARGIN from src/golden.ts. A real in-memory store; the model
// is a fake LLMProvider, never a live one.

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SUGGEST_SCHEMA } from "../src/controller/units/schedule/plugins/suggest/suggest-action.js";
import { suggestDeps } from "../src/controller/units/schedule/plugins/suggest/suggest-deps.js";
import {
  SUGGEST_GOLDEN_DIR, type SuggestCase, buildSuggestCases, exportSuggestCases, formatSuggestCompare, replaySuggestCases, suggestCompareRates,
} from "../src/controller/units/schedule/plugins/suggest/suggest-golden.js";
import { GOLDEN_MARGIN, compareRates } from "../src/golden.js";
import type { Timestamp, UserId } from "../src/core/types.js";
import type { LLMProvider, LLMRequest } from "../src/interfaces/llm-provider.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";

const NOW = "2026-12-04T09:00:00.000Z";
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString() as Timestamp;
const ME = "local:owner" as UserId;
const SECRET = "sk-SECRET-123";
const SETTINGS = { suggestions_max_per_run: 5, suggestions_window_days: 7 };

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function stateDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "suggest-golden-"));
  dirs.push(d);
  return d;
}

async function newStore() {
  const clock = new FakeClock(at(20));
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  return { clock, store };
}

/** A fake LLMProvider: each call answers with `titles(system, message)` and is recorded. */
function fakeModel(titles: (system: string, message: string) => readonly string[]) {
  const calls: LLMRequest[] = [];
  const llm: LLMProvider = {
    async complete(req) {
      calls.push(req);
      const parsed = { suggestions: titles(req.system ?? "", req.messages[0]!.content).map((title) => ({ kind: "automate", title, body: "b", evidence: "e", proposed_action: "a" })) };
      return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0 } };
    },
  };
  return { llm, calls };
}

const deps = (store: SqlFactoryStore, llm: LLMProvider | null = null) =>
  suggestDeps({ store, llm, scanner: new PatternEgressScanner(async () => [SECRET]), settings: () => SETTINGS, prompt: async () => "unused" });

/** A store with: an accepted suggestion (5 days ago, with events and steps before it), a dismissed one (2 days ago,
 * with events), a new one, and an accepted one with no activity in its window (15 days ago). */
async function seeded() {
  const { clock, store } = await newStore();
  clock.set(at(15));
  const lonely = await store.insertSuggestion({ kind: "feedback", title: "Lonely one", body: "b", evidence: "e", proposed_action: "a" });
  await store.answerSuggestion({ id: lonely.id, answer: "accept", reason: null, by: ME });
  await store.addActivityEvents([
    { source: "chrome", host: "ci.example", url: "https://ci.example/private/build/42", title: "Build 42 secret page", at: at(6) },
    { source: "chrome", host: "mail.example", url: "https://mail.example/inbox/thread-9", title: "Inbox: offer letter", at: at(3) },
  ]);
  await store.addFlowSteps([{ source: "chrome", url: "https://ci.example/private/build/42", at: at(5.5), action: "click", role: "button", name: "Rerun job for Alice", order: 0 }]);
  clock.set(at(5));
  const kept = await store.insertSuggestion({ kind: "automate", title: "Rerun the  build each Morning", body: "b", evidence: "[1]", proposed_action: "a" });
  clock.set(at(4));
  await store.answerSuggestion({ id: kept.id, answer: "accept", reason: "saves time", by: ME });
  clock.set(at(2));
  const dropped = await store.insertSuggestion({ kind: "link", title: "Link mail and CI", body: "b", evidence: "[2]", proposed_action: "a" });
  await store.answerSuggestion({ id: dropped.id, answer: "dismiss", reason: "not useful", by: ME });
  clock.set(at(1));
  await store.insertSuggestion({ kind: "feedback", title: "Still waiting", body: "b", evidence: "e", proposed_action: "a" });
  return { store, kept, dropped, lonely };
}

const readCases = async (dir: string) =>
  Promise.all((await readdir(join(dir, SUGGEST_GOLDEN_DIR))).filter((f) => f.endsWith(".json")).sort().map(async (f) => JSON.parse(await readFile(join(dir, SUGGEST_GOLDEN_DIR, f), "utf8")) as SuggestCase));

describe("suggest golden export", () => {
  it("writes one case per answered suggestion whose window has input, with its events, steps, earlier suggestions and answer", async () => {
    const { store, kept, dropped, lonely } = await seeded();
    const dir = await stateDir();
    const summary = await exportSuggestCases(deps(store), dir);
    expect(summary).toMatchObject({ written: 2, no_input: 1, flagged: 0, dir: join(dir, SUGGEST_GOLDEN_DIR) });
    const cases = await readCases(dir);
    expect(cases.map((c) => c.id).sort()).toEqual([kept.id, dropped.id].sort());
    expect(cases.map((c) => c.id)).not.toContain(lonely.id);

    const k = cases.find((c) => c.id === kept.id)!;
    expect(k.suggestion).toEqual({ title: "Rerun the  build each Morning", kind: "automate", answer: "accepted", reason: "saves time" });
    expect(k).toMatchObject({ created_at: at(5), window_days: 7, max: 5 });
    expect(k.events.map((e) => e.host)).toEqual(["ci.example"]); // the mail event is after this suggestion
    expect(k.steps).toEqual([{ at: at(5.5), host: "ci.example", action: "click", role: "button", order: 0 }]);
    // An earlier suggestion keeps the answer it had when this one was made.
    expect(k.earlier).toEqual([{ title: "Lonely one", kind: "feedback", created_at: at(15), state: "accepted", answer_reason: null }]);

    const d = cases.find((c) => c.id === dropped.id)!;
    expect(d.suggestion).toEqual({ title: "Link mail and CI", kind: "link", answer: "dismissed", reason: "not useful" });
    expect(d.events.map((e) => e.host)).toEqual(["mail.example", "ci.example"]);
    expect(d.earlier.map((e) => [e.title, e.state])).toEqual([["Rerun the  build each Morning", "accepted"], ["Lonely one", "accepted"]]);
    await store.close();
  });

  it("writes under <state dir>/golden/suggest and nowhere else", async () => {
    const { store } = await seeded();
    const dir = await stateDir();
    await exportSuggestCases(deps(store), dir);
    expect(await readdir(dir)).toEqual(["golden"]);
    expect(await readdir(join(dir, "golden"))).toEqual(["suggest"]);
    await store.close();
  });

  it("keeps times, hosts, step actions and roles, and the suggestion's title, kind, answer and reason; drops page titles, URL paths and step names", async () => {
    const { store } = await seeded();
    const dir = await stateDir();
    await exportSuggestCases(deps(store), dir);
    const files = await readdir(join(dir, SUGGEST_GOLDEN_DIR));
    for (const f of files) {
      const text = await readFile(join(dir, SUGGEST_GOLDEN_DIR, f), "utf8");
      for (const gone of ["Build 42 secret page", "Inbox: offer letter", "/private/build/42", "/inbox/thread-9", "Rerun job for Alice", "https://"]) expect(text).not.toContain(gone);
    }
    const all = JSON.stringify(await readCases(dir));
    for (const kept of ["ci.example", at(5.5), "click", "button", "saves time", "not useful", "Link mail and CI", "dismissed"]) expect(all).toContain(kept);
    await store.close();
  });

  it("scans every case (channel log) before writing; a flagged case writes nothing and is counted", async () => {
    const { store } = await seeded();
    const scanned: { channel: string; content: string }[] = [];
    const scanner = { async scan(channel: "log", content: string) {
      scanned.push({ channel, content });
      return content.includes("Link mail and CI") ? { clean: false as const, findings: [{ rule: "test_rule" }] } : { clean: true as const };
    } };
    const dir = await stateDir();
    const summary = await exportSuggestCases(suggestDeps({ store, llm: null, scanner, settings: () => SETTINGS, prompt: async () => null }), dir);
    expect(summary).toMatchObject({ written: 1, flagged: 1, no_input: 1 });
    expect(scanned).toHaveLength(2);
    expect(scanned.every((s) => s.channel === "log")).toBe(true);
    expect((await readCases(dir)).map((c) => c.suggestion.title)).toEqual(["Rerun the  build each Morning"]);
    await store.close();
  });

  it("buildSuggestCases leaves out a new suggestion and one with nothing in its window", () => {
    const row = (id: string, state: "new" | "accepted", created_at: string) =>
      ({ id, kind: "automate" as const, title: id, body: "", evidence: "", proposed_action: "", created_at, state, answer_reason: null, answered_at: state === "new" ? null : created_at });
    const r = buildSuggestCases({ events: [{ seq: 1, source: "c", host: "h.example", url: "https://h.example/p", title: "t", at: at(3) }], steps: [], suggestions: [row("a", "accepted", at(2)), row("b", "new", at(1)), row("c", "accepted", at(10))], days: 7, max: 5 });
    expect(r.cases.map((c) => c.id)).toEqual(["a"]);
    expect(r.no_input).toBe(1);
  });
});

/** Two cases: one accepted ("Check CI"), one dismissed ("Read mail"). */
function cases(): SuggestCase[] {
  const base = { created_at: at(1), window_days: 7, max: 5, events: [{ seq: 1, at: at(2), host: "ci.example" }], steps: [{ at: at(2), host: "ci.example", action: "click", role: "button", order: 0 }], earlier: [] };
  return [
    { ...base, id: "sg_a", suggestion: { title: "Check CI", kind: "automate", answer: "accepted", reason: null } },
    { ...base, id: "sg_d", suggestion: { title: "Read mail", kind: "feedback", answer: "dismissed", reason: "no" } },
  ];
}

async function writeCases(dir: string, list: readonly SuggestCase[]) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(dir, SUGGEST_GOLDEN_DIR), { recursive: true });
  for (const c of list) await writeFile(join(dir, SUGGEST_GOLDEN_DIR, `${c.id}.json`), JSON.stringify(c));
}

const replayDeps = (llm: LLMProvider, dir: string, scanner = new PatternEgressScanner(async () => [SECRET])) => {
  const d = suggestDeps({ store: null as never, llm, scanner, settings: () => SETTINGS, prompt: async () => null });
  return { model: d.model, scan: d.scan, compare: compareRates, margin: GOLDEN_MARGIN, stateDir: dir, now: NOW };
};

describe("suggest golden replay", () => {
  it("sends each case through the base prompt, then the head prompt, one model call per case and side", async () => {
    const dir = await stateDir();
    await writeCases(dir, cases());
    const m = fakeModel(() => ["  check   ci "]);
    const report = await replaySuggestCases(replayDeps(m.llm, dir), { basePrompt: "BASE", headPrompt: "HEAD" });
    expect(m.calls.map((c) => c.system)).toEqual(["BASE", "BASE", "HEAD", "HEAD"]);
    expect(m.calls[0]).toMatchObject({ output_schema: SUGGEST_SCHEMA });
    expect(m.calls[0]!.messages[0]!.content).toContain("ci.example");
    expect(m.calls[0]!.messages[0]!.content).toContain("click button");
    // Normalized title match: "  check   ci " keeps "Check CI"; "Read mail" is avoided.
    expect(report.base.accepted_kept).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(report.base.dismissed_avoided).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(report.base.dismissed_repeated).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    expect(report.cases.find((c) => c.id === "sg_a")).toMatchObject({ answer: "accepted", base: "kept", head: "kept" });
    expect(report.cases.find((c) => c.id === "sg_d")).toMatchObject({ answer: "dismissed", base: "avoided", head: "avoided" });
    expect(report.outcome).toBe("pass");
  });

  it("fails when accepted kept drops by more than GOLDEN_MARGIN", async () => {
    const dir = await stateDir();
    await writeCases(dir, cases());
    const m = fakeModel((system) => (system === "BASE" ? ["Check CI"] : []));
    const report = await replaySuggestCases(replayDeps(m.llm, dir), { basePrompt: "BASE", headPrompt: "HEAD" });
    expect(report.outcome).toBe("fail");
    expect(report.reason).toContain("accepted_kept dropped");
    expect(report.margin).toBe(GOLDEN_MARGIN);
  });

  it("fails when dismissed repeated rises by more than GOLDEN_MARGIN", async () => {
    const dir = await stateDir();
    await writeCases(dir, cases());
    const m = fakeModel((system) => (system === "HEAD" ? ["Check CI", "read MAIL"] : ["Check CI"]));
    const report = await replaySuggestCases(replayDeps(m.llm, dir), { basePrompt: "BASE", headPrompt: "HEAD" });
    expect(report.outcome).toBe("fail");
    expect(report.reason).toContain("dismissed_repeated rose");
    expect(report.cases.find((c) => c.id === "sg_d")).toMatchObject({ base: "avoided", head: "repeated" });
  });

  it("is skipped when a rate has no case", async () => {
    const dir = await stateDir();
    await writeCases(dir, cases().filter((c) => c.suggestion.answer === "accepted"));
    const report = await replaySuggestCases(replayDeps(fakeModel(() => []).llm, dir), { basePrompt: "BASE", headPrompt: "HEAD" });
    expect(report.outcome).toBe("skipped");
    expect(report.reason).toContain("dismissed_repeated");
  });

  it("matches compareRates on the mapped rates", () => {
    const r = (n: number, d: number) => ({ numerator: n, denominator: d, value: d === 0 ? null : n / d });
    const side = (kept: number, repeated: number) => ({ accepted_kept: r(kept, 20), dismissed_avoided: r(20 - repeated, 20), dismissed_repeated: r(repeated, 20) });
    expect(suggestCompareRates(compareRates, GOLDEN_MARGIN, side(20, 0), side(19, 1)).outcome).toBe("pass"); // exactly the margin
    expect(suggestCompareRates(compareRates, GOLDEN_MARGIN, side(20, 0), side(18, 0)).outcome).toBe("fail");
  });

  it("writes its result file under <state dir>/golden/suggest/results after an egress scan; a flagged result writes nothing", async () => {
    const dir = await stateDir();
    await writeCases(dir, cases());
    const report = await replaySuggestCases(replayDeps(fakeModel(() => ["Check CI"]).llm, dir), { basePrompt: "BASE", headPrompt: "HEAD" });
    expect(report.results_file.startsWith(join(dir, SUGGEST_GOLDEN_DIR, "results"))).toBe(true);
    expect(JSON.parse(await readFile(report.results_file, "utf8"))).toMatchObject({ outcome: "pass", margin: GOLDEN_MARGIN });
    expect(formatSuggestCompare(report)).toContain("pass");

    const other = await stateDir();
    await writeCases(other, cases());
    const leaky = fakeModel(() => ["Check CI"]);
    const scanned: string[] = [];
    const scanner = { async scan(_c: "log", content: string) { scanned.push(content); return content.includes('"outcome"') ? { clean: false as const, findings: [{ rule: "test_rule" }] } : { clean: true as const }; } };
    const d = suggestDeps({ store: null as never, llm: leaky.llm, scanner, settings: () => SETTINGS, prompt: async () => null });
    await expect(replaySuggestCases({ model: d.model, scan: d.scan, compare: compareRates, margin: GOLDEN_MARGIN, stateDir: other, now: NOW }, { basePrompt: "BASE", headPrompt: "HEAD" })).rejects.toThrow(/test_rule/);
    expect(await readdir(join(other, SUGGEST_GOLDEN_DIR))).not.toContain("results");
    expect(scanned.length).toBeGreaterThan(0);
  });
});
