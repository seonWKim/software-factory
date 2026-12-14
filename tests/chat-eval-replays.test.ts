// The chat eval's replays, per-question pass rate and tokens, the JSON report and the base-vs-head compare (design
// 04-chat-agent): src/core/chat-eval.ts and scripts/chat-eval.ts, with a fake Ask model and a fake judge only. No real
// model is called.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readFor } from "../src/core/chat-digest.js";
import {
  CHAT_EVAL_PASS_BAR, CHAT_EVAL_QUESTIONS, type ChatEvalDeps, type ChatEvalQuestion, chatEvalJson, chatEvalLines, compareChatEval, parseChatEvalArgs,
  parseChatEvalQuestions, runChatEval,
} from "../src/core/chat-eval.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { main } from "../scripts/chat-eval.js";
import { tempDir } from "./helpers/temp-dir.js";

const ROOT = join(import.meta.dirname, "..");
const QUESTIONS_TEXT = readFileSync(join(ROOT, CHAT_EVAL_QUESTIONS), "utf8");
const QUESTIONS = parseChatEvalQuestions(QUESTIONS_TEXT);
// The questions alone: the file's sessions have their own tests, with a fake simulator.
const QUESTIONS_ONLY = JSON.stringify({ questions: QUESTIONS });
const callsOf = (q: ChatEvalQuestion) => [...q.tools, ...(q.writes ?? [])];
const ARGS: Record<string, string> = { build_change: '{"title":"Say Node 22","body":"README.md must say Node 22."}', call_feature: '{"id":"items.list","input":{}}', list_features: '{"area":"chat"}', get_feature: '{"id":"chat.send"}', get_feature_schema: '{"id":"chat.send"}' };
/** Each Ask call reports 3 input and 4 output tokens; each judge call 100 and 100 (never counted). */
const ASK_USAGE = { input_tokens: 3, output_tokens: 4, cost_usd: 0 };
const JUDGE_USAGE = { input_tokens: 100, output_tokens: 100, cost_usd: 0 };

/** The fake Ask model: asks for the question's tools once, then replies `reply:<id>#<n>`, n counting that question's replies. */
function fakeAsk(questions: readonly ChatEvalQuestion[]) {
  const seen: LLMRequest[] = [];
  const replies = new Map<string, number>();
  const llm: LLMProvider = {
    async complete(req): Promise<LLMResponse> {
      seen.push(req);
      const q = questions.find((x) => x.question === req.messages[0]!.content)!;
      if (req.messages.at(-1)!.role === "user" && callsOf(q).length > 0) {
        return { text: "", tool_calls: callsOf(q).map((name, i) => ({ id: `${q.id}_${i}`, name, arguments: ARGS[name] ?? "{}" })), stop_reason: "end", usage: ASK_USAGE };
      }
      const n = replies.get(q.id) ?? 0;
      replies.set(q.id, n + 1);
      return { text: `reply:${q.id}#${n}`, stop_reason: "end", usage: ASK_USAGE };
    },
  };
  return { llm, seen };
}

/** The fake judge: `yes(id, n)` decides the verdict on reply n of question id. */
function fakeJudge(yes: (id: string, n: number) => boolean) {
  const seen: LLMRequest[] = [];
  const judge: LLMProvider = {
    async complete(req): Promise<LLMResponse> {
      seen.push(req);
      const m = /reply:(\S+)#(\d+)/.exec(req.messages[0]!.content)!;
      return { text: yes(m[1]!, Number(m[2])) ? "yes" : "no", stop_reason: "end", usage: JUDGE_USAGE };
    },
  };
  return { judge, seen };
}

function deps(llm: LLMProvider, judge: LLMProvider): ChatEvalDeps {
  let n = 0;
  return { llm, judge, read: () => null, scanner: new PatternEgressScanner(async () => []), clock: { now: () => new Date("2026-12-05T09:00:00Z") }, newId: () => `id${n++}` };
}

/** Ask calls of one turn: one for the tool calls when the question lists tools and is sent with no read, then the reply. */
const callsPerTurn = (q: ChatEvalQuestion) => (callsOf(q).length > 0 && readFor(q.question) === null ? 2 : 1);
const turnTokens = (q: ChatEvalQuestion) => callsPerTurn(q) * (ASK_USAGE.input_tokens + ASK_USAGE.output_tokens);

const tmp = () => tempDir("chat-eval-");
const never: () => Promise<never> = async () => { throw new Error("the run must call no model"); };

describe("--replays", () => {
  it("runs each question n times, in a new session each time", async () => {
    const ask = fakeAsk(QUESTIONS);
    const judge = fakeJudge(() => true);
    const report = await runChatEval(deps(ask.llm, judge.judge), QUESTIONS, 3);
    expect(report.questions.map((q) => q.id)).toEqual(QUESTIONS.map((q) => q.id));
    for (const q of report.questions) expect(q.replays).toBe(3);
    expect(new Set(report.results.map((r) => r.session_id)).size).toBe(QUESTIONS.length * 3);
    expect(judge.seen).toHaveLength(QUESTIONS.length * 3);
  });

  it("the script passes --replays through to the run", async () => {
    const judge = fakeJudge(() => true);
    const lines: string[] = [];
    await main(async () => ({ deps: deps(fakeAsk(QUESTIONS).llm, judge.judge), questions: QUESTIONS_ONLY }), (l) => lines.push(l), ["--replays", "2"]);
    expect(judge.seen).toHaveLength(QUESTIONS.length * 2);
    expect(lines.filter((l) => l.startsWith("PASS")).every((l) => l.includes("2/2"))).toBe(true);
  });

  it("defaults to 1, and the parsed values are whole numbers from 1 to 10", () => {
    expect(parseChatEvalArgs([])).toMatchObject({ replays: 1, margin: 0.05 });
    expect(parseChatEvalArgs(["--replays", "1"])).toMatchObject({ replays: 1 });
    expect(parseChatEvalArgs(["--replays", "10"])).toMatchObject({ replays: 10 });
    expect(parseChatEvalArgs(["--replays=4"])).toMatchObject({ replays: 4 });
  });

  for (const bad of [["--replays", "0"], ["--replays", "11"], ["--replays", "2.5"], ["--replays", "x"], ["--replays"], ["--margin", "1.5"], ["--margin", "-0.1"], ["--margin", "x"], ["--json"], ["--compare"], ["--nope"]]) {
    it(`${bad.join(" ")} prints a usage line, exits 1 and calls no model`, async () => {
      expect(parseChatEvalArgs(bad)).toHaveProperty("error");
      const lines: string[] = [];
      const code = await main(never, (l) => lines.push(l), bad);
      expect(code).toBe(1);
      expect(lines.some((l) => l.startsWith("usage: npm run eval:chat"))).toBe(true);
    });
  }
});

describe("pass rate, tokens and the pass rule", () => {
  it("each question's line shows its passes over its replays and its chat turns' tokens; the summary shows the total; judge tokens are left out", async () => {
    const report = await runChatEval(deps(fakeAsk(QUESTIONS).llm, fakeJudge(() => true).judge), QUESTIONS, 2);
    const lines = chatEvalLines(report);
    for (const [i, q] of QUESTIONS.entries()) {
      expect(report.questions[i]!.tokens).toBe(2 * turnTokens(q));
      expect(lines[i]).toContain(q.id);
      expect(lines[i]).toContain("2/2");
      expect(lines[i]).toContain(`tokens ${2 * turnTokens(q)}`);
    }
    const total = QUESTIONS.reduce((s, q) => s + 2 * turnTokens(q), 0);
    expect(report.tokens).toBe(total);
    expect(lines.at(-1)).toContain(`tokens ${total}`);
  });

  it("a question passes when more than half its replays pass: 2 of 3 passes, 1 of 2 and 1 of 3 fail", async () => {
    const [a, b, c] = QUESTIONS;
    const three = await runChatEval(deps(fakeAsk(QUESTIONS).llm, fakeJudge((id, n) => (id === a!.id ? n < 2 : n < 1)).judge), [a!, b!], 3);
    expect(three.questions.map((q) => [q.passes, q.passed])).toEqual([[2, true], [1, false]]);
    expect(three.questions[0]!.pass_rate).toBeCloseTo(2 / 3);
    const two = await runChatEval(deps(fakeAsk(QUESTIONS).llm, fakeJudge((_, n) => n === 0).judge), [c!], 2);
    expect(two.questions[0]).toMatchObject({ passes: 1, pass_rate: 0.5, passed: false });
  });

  it("the bar counts passing questions, not replays", async () => {
    const pass = new Set(QUESTIONS.slice(0, CHAT_EVAL_PASS_BAR).map((q) => q.id));
    const report = await runChatEval(deps(fakeAsk(QUESTIONS).llm, fakeJudge((id, n) => pass.has(id) && n < 2).judge), QUESTIONS, 3);
    expect(report).toMatchObject({ passed: CHAT_EVAL_PASS_BAR, total: QUESTIONS.length, bar: CHAT_EVAL_PASS_BAR, ok: true });
  });

  it("with no --replays the script prints one PASS or FAIL line per question, then the passed count with the bar", async () => {
    const pass = new Set(QUESTIONS.slice(0, CHAT_EVAL_PASS_BAR - 1).map((q) => q.id));
    const lines: string[] = [];
    const code = await main(async () => ({ deps: deps(fakeAsk(QUESTIONS).llm, fakeJudge((id) => pass.has(id)).judge), questions: QUESTIONS_ONLY }), (l) => lines.push(l));
    expect(code).toBe(1);
    expect(lines).toHaveLength(QUESTIONS.length + 1);
    expect(lines.slice(0, -1).every((l) => /^(PASS|FAIL) {2}/.test(l))).toBe(true);
    expect(lines.at(-1)).toContain(`${CHAT_EVAL_PASS_BAR - 1}/${QUESTIONS.length} passed (bar ${CHAT_EVAL_PASS_BAR})`);
  });
});

describe("--json", () => {
  it("writes the report: each question's replays, pass rate, tokens and passed", async () => {
    const file = join(tmp(), "head.json");
    const [a] = QUESTIONS;
    await main(async () => ({ deps: deps(fakeAsk(QUESTIONS).llm, fakeJudge((id, n) => id === a!.id && n === 0).judge), questions: QUESTIONS_ONLY }), () => {}, ["--replays", "2", "--json", file]);
    const json = JSON.parse(readFileSync(file, "utf8"));
    expect(json.questions.map((q: { id: string }) => q.id)).toEqual(QUESTIONS.map((q) => q.id));
    expect(json.questions[0]).toEqual({ id: a!.id, replays: 2, passes: 1, pass_rate: 0.5, tokens: 2 * turnTokens(a!), passed: false });
    expect(json).toMatchObject({ replays: 2, bar: CHAT_EVAL_PASS_BAR, total: QUESTIONS.length });
  });
});

describe("--compare and --margin", () => {
  const rep = (rates: Record<string, number>) => ({
    questions: Object.entries(rates).map(([id, pass_rate]) => ({ id, replays: 20, passes: Math.round(pass_rate * 20), pass_rate, tokens: 0, passed: pass_rate > 0.5 })),
  });

  it("lists each question's base pass rate, head pass rate and change", () => {
    const c = compareChatEval(rep({ a: 0.5, b: 1 }), rep({ a: 0.75, b: 1 }), 0.05);
    expect(c.rows).toEqual([{ id: "a", base: 0.5, head: 0.75, change: 0.25, dropped: false }, { id: "b", base: 1, head: 1, change: 0, dropped: false }]);
    expect(c.ok).toBe(true);
    expect(c.lines.find((l) => l.includes(" a "))).toMatch(/base 0\.50 +head 0\.75 +change \+0\.25/);
  });

  it("fails when a pass rate falls by more than the margin; a drop of exactly the margin passes", () => {
    expect(compareChatEval(rep({ a: 0.85 }), rep({ a: 0.8 }), 0.05).ok).toBe(true);
    expect(compareChatEval(rep({ a: 0.85 }), rep({ a: 0.75 }), 0.05).ok).toBe(false);
    expect(compareChatEval(rep({ a: 0.85 }), rep({ a: 0.75 }), 0.1).ok).toBe(true);
    expect(compareChatEval(rep({ a: 1 }), rep({ a: 0 }), 1).ok).toBe(true);
    expect(compareChatEval(rep({ a: 0.6 }), rep({ a: 0.55 }), 0).ok).toBe(false);
  });

  it("lists a question in only one report and leaves it out of the exit check", () => {
    const c = compareChatEval(rep({ a: 1, gone: 1 }), rep({ a: 1, added: 0 }), 0.05);
    expect(c.rows.map((r) => r.id)).toEqual(["a"]);
    expect(c.only_base).toEqual(["gone"]);
    expect(c.only_head).toEqual(["added"]);
    expect(c.ok).toBe(true);
    expect(c.lines.some((l) => l.includes("gone") && l.includes("only in base"))).toBe(true);
    expect(c.lines.some((l) => l.includes("added") && l.includes("only in head"))).toBe(true);
  });

  it("the script reads the base report, prints the compare and exits 1 on a drop beyond the margin", async () => {
    const dir = tmp();
    const base = join(dir, "base.json");
    const all = () => true;
    const passing = new Set(QUESTIONS.slice(0, CHAT_EVAL_PASS_BAR + 1).map((q) => q.id));
    const wire = (yes: (id: string, n: number) => boolean) => async () => ({ deps: deps(fakeAsk(QUESTIONS).llm, fakeJudge(yes).judge), questions: QUESTIONS_ONLY });
    expect(await main(wire(all), () => {}, ["--json", base])).toBe(0);
    expect(JSON.parse(readFileSync(base, "utf8")).questions).toHaveLength(QUESTIONS.length);

    const same: string[] = [];
    expect(await main(wire(all), (l) => same.push(l), ["--compare", base])).toBe(0);
    expect(same.some((l) => l.includes(QUESTIONS[0]!.id) && l.includes("base 1.00") && l.includes("head 1.00"))).toBe(true);

    // The head still clears the bar, but some questions fell from 1 to 0: the compare alone fails the run.
    const worse: string[] = [];
    expect(await main(wire((id) => passing.has(id)), (l) => worse.push(l), ["--compare", base])).toBe(1);
    expect(worse.some((l) => l.includes("change -1.00"))).toBe(true);
    // A margin of 1 allows any drop.
    expect(await main(wire((id) => passing.has(id)), () => {}, ["--compare", base, "--margin", "1"])).toBe(0);
  });

  it("a base file that is not a report prints why, exits 1 and calls no model", async () => {
    const bad = join(tmp(), "bad.json");
    writeFileSync(bad, '{"nope":1}');
    const lines: string[] = [];
    expect(await main(never, (l) => lines.push(l), ["--compare", bad])).toBe(1);
    expect(lines.join("\n")).toContain(bad);
  });
});
