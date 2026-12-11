// Suggest golden cases (design 08-suggestions): the owner's answered suggestions become local cases, and a prompt change
// to prompts/suggest.md is replayed base vs head on them. Started by scripts/suggest-golden.ts; nothing here runs in the
// factory's loops.
// - Export: each accepted or dismissed suggestion whose window (the `suggestions_window_days` days up to its created_at)
//   holds events or page steps becomes one case under `<state dir>/golden/suggest/<id>.json`: event times and hosts, step
//   times, hosts, actions, roles and orders, the earlier suggestions with the answer each had then, and the suggestion's
//   title, kind, answer and reason. Page titles, URL paths and step names are dropped. Each case is egress-scanned
//   (channel log) first; a flagged case writes nothing and is counted.
// - Replay: each case goes through the base prompt, then the head prompt, one model call per case and side, with the
//   suggest run's own message and schema. An accepted case is kept when a replayed title matches its title, a dismissed
//   case repeated when one matches (trimmed, lower case, inner spaces as one). The verdict is src/golden.ts's
//   compareRates with GOLDEN_MARGIN, given by the caller (this folder imports nothing outside the controller):
//   accepted_kept as its catch rate, dismissed_repeated as its false-alarm rate. The result file is egress-scanned first.

import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SuggestDeps, SuggestEvent, SuggestRow, SuggestStep } from "../ports.js";
import { DAY_MS, EARLIER_LIMIT, EVENTS_LIMIT, STEPS_LIMIT, SUGGEST_SCHEMA, flowsOf, suggestMessage, suggestionsOf, titleKey } from "./suggest-action.js";

/** Where cases live, under the state dir; the replay's result files go in its `results` folder. */
export const SUGGEST_GOLDEN_DIR = join("golden", "suggest");
/** The most suggestions one export reads (newest first). */
const ANSWERED_LIMIT = 1000;

type Answer = "accepted" | "dismissed";

/** One case: the input a suggest run had when it wrote the suggestion, without page content, and the owner's answer. */
export interface SuggestCase {
  id: string;
  created_at: string;
  window_days: number;
  max: number;
  /** Newest first, as the store lists them. */
  events: { seq: number; at: string; host: string }[];
  steps: { at: string; host: string; action: string; role: string; order: number }[];
  /** Newest first, each with the answer it had at `created_at` (`new` when answered later). */
  earlier: { title: string; kind: SuggestRow["kind"]; created_at: string; state: SuggestRow["state"]; answer_reason: string | null }[];
  suggestion: { title: string; kind: SuggestRow["kind"]; answer: Answer; reason: string | null };
}

const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return ""; } };

/** The cases of the answered `suggestions` whose window holds an event or a step, and how many had none. */
export function buildSuggestCases(input: { events: readonly SuggestEvent[]; steps: readonly SuggestStep[]; suggestions: readonly SuggestRow[]; days: number; max: number }): { cases: SuggestCase[]; no_input: number } {
  const cases: SuggestCase[] = [];
  let no_input = 0;
  for (const s of input.suggestions) {
    if (s.state === "new") continue;
    const end = Date.parse(s.created_at), start = end - input.days * DAY_MS;
    const within = (at: string) => { const t = Date.parse(at); return t >= start && t <= end; };
    const events = input.events.filter((e) => within(e.at)).map((e) => ({ seq: e.seq, at: e.at, host: e.host }));
    const steps = input.steps.filter((x) => within(x.at)).map((x) => ({ at: x.at, host: hostOf(x.url), action: x.action, role: x.role, order: x.order }));
    if (events.length === 0 && steps.length === 0) { no_input++; continue; }
    const earlier = input.suggestions.filter((e) => Date.parse(e.created_at) < end).slice(0, EARLIER_LIMIT).map((e) => {
      const then = e.answered_at !== null && Date.parse(e.answered_at) <= end;
      return { title: e.title, kind: e.kind, created_at: e.created_at, state: then ? e.state : "new" as const, answer_reason: then ? e.answer_reason : null };
    });
    cases.push({ id: s.id, created_at: s.created_at, window_days: input.days, max: input.max, events, steps, earlier, suggestion: { title: s.title, kind: s.kind, answer: s.state === "dismissed" ? "dismissed" : "accepted", reason: s.answer_reason } });
  }
  return { cases, no_input };
}

export interface ExportSummary { written: number; no_input: number; flagged: number; dir: string }

const goldenDir = (stateDir: string) => join(stateDir, SUGGEST_GOLDEN_DIR);
const fileName = (id: string) => `${id.replace(/[^\w-]/g, "_")}.json`;

/** Reads the store through the suggest run's ports (the newest 1000 events and steps), and writes each case that scans clean. Safe to run twice: a case is replaced whole. */
export async function exportSuggestCases(deps: Pick<SuggestDeps, "events" | "steps" | "suggestions" | "scan" | "settings">, stateDir: string): Promise<ExportSummary> {
  const { suggestions_window_days: days, suggestions_max_per_run: max } = deps.settings();
  const { cases, no_input } = buildSuggestCases({ events: await deps.events(EVENTS_LIMIT), steps: await deps.steps(STEPS_LIMIT), suggestions: await deps.suggestions(ANSWERED_LIMIT), days, max });
  const dir = goldenDir(stateDir);
  let written = 0, flagged = 0;
  for (const c of cases) {
    const body = `${JSON.stringify(c, null, 2)}\n`;
    if ((await deps.scan(body)).length > 0) { flagged++; continue; }
    await mkdir(dir, { recursive: true });
    const file = join(dir, fileName(c.id)), tmp = `${file}.tmp`;
    await writeFile(tmp, body);
    await rename(tmp, file);
    written++;
  }
  return { written, no_input, flagged, dir };
}

/** The cases under `<state dir>/golden/suggest`, sorted by file name. */
async function loadSuggestCases(stateDir: string): Promise<SuggestCase[]> {
  const dir = goldenDir(stateDir);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: SuggestCase[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const c = JSON.parse(await readFile(join(dir, name), "utf8")) as SuggestCase;
    if (typeof c?.id !== "string" || !Array.isArray(c.events) || !Array.isArray(c.steps) || !Array.isArray(c.earlier) || (c.suggestion?.answer !== "accepted" && c.suggestion?.answer !== "dismissed")) {
      throw new Error(`${SUGGEST_GOLDEN_DIR}/${name} is not a suggest case`);
    }
    out.push(c);
  }
  return out;
}

/** The suggest run's message for a case: its events and steps with no page content, and its earlier suggestions. */
function caseMessage(c: SuggestCase): string {
  const events: SuggestEvent[] = c.events.map((e) => ({ seq: e.seq, source: "golden", host: e.host, url: "", title: "", at: e.at }));
  const steps: SuggestStep[] = c.steps.map((s) => ({ source: "golden", url: s.host, at: s.at, action: s.action, role: s.role, name: "", order: s.order }));
  const earlier: SuggestRow[] = c.earlier.map((e, i) => ({ id: `earlier_${i}`, kind: e.kind, title: e.title, body: "", evidence: "", proposed_action: "", created_at: e.created_at, state: e.state, answer_reason: e.answer_reason, answered_at: null }));
  return suggestMessage({ max: c.max, days: c.window_days, events, flows: flowsOf(steps), earlier });
}

/** kept / missed for an accepted case, avoided / repeated for a dismissed one; errored when the model failed. */
export type CaseScore = "kept" | "missed" | "avoided" | "repeated" | "errored";

async function replayOne(model: NonNullable<SuggestDeps["model"]>, system: string, c: SuggestCase): Promise<CaseScore> {
  const answer = await model({ system, message: caseMessage(c), output_schema: SUGGEST_SCHEMA });
  if (!answer.ok) return "errored";
  const matched = suggestionsOf(answer.parsed).some((s) => titleKey(s.title) === titleKey(c.suggestion.title));
  return c.suggestion.answer === "accepted" ? (matched ? "kept" : "missed") : matched ? "repeated" : "avoided";
}

export interface Rate { numerator: number; denominator: number; value: number | null }
export interface SuggestRates { accepted_kept: Rate; dismissed_avoided: Rate; dismissed_repeated: Rate }

const rate = (numerator: number, denominator: number): Rate => ({ numerator, denominator, value: denominator === 0 ? null : numerator / denominator });

/** The rates over one side's scores; an errored case counts in none. */
export function suggestRates(scores: readonly CaseScore[]): SuggestRates {
  const n = (s: CaseScore) => scores.filter((x) => x === s).length;
  const dismissed = n("avoided") + n("repeated");
  return { accepted_kept: rate(n("kept"), n("kept") + n("missed")), dismissed_avoided: rate(n("avoided"), dismissed), dismissed_repeated: rate(n("repeated"), dismissed) };
}

export type CompareOutcome = "pass" | "fail" | "skipped";
/** src/golden.ts's compareRates, by shape. */
export type CompareRates = (base: GoldenRates, head: GoldenRates, margin: number) => { outcome: CompareOutcome; reason: string | null };
type GoldenRates = { pass_rate: Rate; catch_rate: Rate; false_alarm_rate: Rate };

/** compareRates over the suggest rates: accepted_kept as the catch rate, dismissed_repeated as the false-alarm rate, its reason in the suggest names. */
export function suggestCompareRates(compare: CompareRates, margin: number, base: SuggestRates, head: SuggestRates): { outcome: CompareOutcome; reason: string | null } {
  const golden = (r: SuggestRates): GoldenRates => {
    const right = r.accepted_kept.numerator + r.dismissed_avoided.numerator;
    return { pass_rate: rate(right, r.accepted_kept.denominator + r.dismissed_avoided.denominator), catch_rate: r.accepted_kept, false_alarm_rate: r.dismissed_repeated };
  };
  const v = compare(golden(base), golden(head), margin);
  return { outcome: v.outcome, reason: v.reason === null ? null : v.reason.replace(/catch_rate/g, "accepted_kept").replace(/false_alarm_rate/g, "dismissed_repeated").replace(/no completed case/g, "no case") };
}

export interface SuggestCompareReport {
  outcome: CompareOutcome;
  reason: string | null;
  margin: number;
  base: SuggestRates;
  head: SuggestRates;
  cases: { id: string; answer: Answer; base: CaseScore; head: CaseScore }[];
  results_file: string;
}

export interface ReplayDeps {
  model: SuggestDeps["model"];
  scan: SuggestDeps["scan"];
  compare: CompareRates;
  margin: number;
  stateDir: string;
  /** The replay's time (ISO), naming its result file. */
  now: string;
}

/** Replays every case with the base prompt, then the head prompt, compares the rates, and writes the scanned result file. */
export async function replaySuggestCases(deps: ReplayDeps, prompts: { basePrompt: string; headPrompt: string }): Promise<SuggestCompareReport> {
  const model = deps.model;
  if (model === null) throw new Error("no model is set up: nothing replayed");
  const cases = await loadSuggestCases(deps.stateDir);
  const side = async (system: string) => { const out: CaseScore[] = []; for (const c of cases) out.push(await replayOne(model, system, c)); return out; };
  const b = await side(prompts.basePrompt), h = await side(prompts.headPrompt);
  const base = suggestRates(b), head = suggestRates(h);
  const verdict = suggestCompareRates(deps.compare, deps.margin, base, head);
  const dir = join(goldenDir(deps.stateDir), "results");
  const results_file = join(dir, `compare-${deps.now.replace(/[:.]/g, "-")}.json`);
  const report: SuggestCompareReport = { ...verdict, margin: deps.margin, base, head, cases: cases.map((c, i) => ({ id: c.id, answer: c.suggestion.answer, base: b[i]!, head: h[i]! })), results_file };
  const body = `${JSON.stringify({ at: deps.now, ...report, results_file: undefined }, null, 2)}\n`;
  const rules = await deps.scan(body);
  if (rules.length > 0) throw new Error(`egress scan blocked the result file (nothing written): ${[...new Set(rules)].join(", ")}`);
  await mkdir(dir, { recursive: true });
  await writeFile(results_file, body, { flag: "wx" });
  return report;
}

const formatRate = (name: string, r: Rate) => (r.value === null ? `${name}: n/a (${r.numerator}/${r.denominator})` : `${name}: ${r.numerator}/${r.denominator} = ${r.value.toFixed(3)}`);

/** The report as Markdown, for a terminal. */
export function formatSuggestCompare(r: SuggestCompareReport): string {
  const errored = (k: "base" | "head") => r.cases.filter((c) => c[k] === "errored").length;
  const side = (name: string, s: SuggestRates) => `- ${name}: ${formatRate("accepted_kept", s.accepted_kept)}; ${formatRate("dismissed_avoided", s.dismissed_avoided)}`;
  return [
    `## suggest golden compare: ${r.outcome}`, "",
    ...(r.reason ? [`${r.outcome === "skipped" ? "Comparison skipped" : "Failed"}: ${r.reason}.`] : []),
    side("base", r.base), side("head", r.head), `- cases: ${r.cases.length} (errored: base ${errored("base")}, head ${errored("head")}, counted in no rate)`, `- margin: ${r.margin}`, `- results: ${r.results_file}`,
  ].join("\n");
}
