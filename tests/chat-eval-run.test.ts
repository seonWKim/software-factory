// The chat's eval run (design 04-chat-agent): src/core/chat-eval.ts, scripts/chat-eval.ts and the controller's daily
// chat-eval unit, with a fake Ask model and a fake judge only. No real model is called.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readFor } from "../src/core/chat-digest.js";
import {
  CHAT_EVAL_CURSOR, CHAT_EVAL_FIXTURE, CHAT_EVAL_FIXTURE_LARGE, CHAT_EVAL_PASS_BAR, chatEvalCaller, CHAT_EVAL_QUESTIONS, type ChatEvalDeps, type ChatEvalQuestion, chatEvalDaily, chatEvalExitCode,
  chatEvalJson, chatEvalLines, chatEvalSchedule, type ChatEvalSession, parseChatEvalQuestions, parseChatEvalSessions, runChatEval,
} from "../src/core/chat-eval.js";
import { ChatEvalUnit } from "../src/controller/units/chat-eval/chat-eval.unit.js";
import { CHAT_FAILURE_WORDS, chatEvalFailedAlert, failuresOf } from "../src/core/alarms.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { newStore } from "./helpers/store.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { main } from "../scripts/chat-eval.js";

const ROOT = join(import.meta.dirname, "..");
const QUESTIONS_TEXT = readFileSync(join(ROOT, CHAT_EVAL_QUESTIONS), "utf8");
const USAGE = { input_tokens: 1, output_tokens: 1, cost_usd: 0 };
const CHAT_TOOLS = ["list_areas", "list_features", "get_feature", "get_feature_schema", "call_feature", "show_cards"];
const ARGS: Record<string, string> = {
  list_areas: "{}", list_features: '{"area":"chat"}', get_feature: '{"id":"chat.send"}', get_feature_schema: '{"id":"chat.send"}',
  call_feature: '{"id":"items.list","input":{"blocked_on":"human"}}',
  build_change: '{"title":"Say Node 22","body":"README.md must say Node 22.18 or later."}',
};

/**
 * The fake Ask model: for a question, first asks for the tools `calls(q)` names (each once), then replies
 * `reply:<id>`. Every request is kept.
 */
function fakeAsk(questions: readonly ChatEvalQuestion[], calls: (q: ChatEvalQuestion) => readonly string[] = (q) => [...q.tools, ...(q.writes ?? [])]) {
  const seen: LLMRequest[] = [];
  const llm: LLMProvider = {
    async complete(req): Promise<LLMResponse> {
      seen.push(req);
      const q = questions.find((x) => x.question === req.messages[0]!.content)!;
      const wanted = calls(q);
      if (req.messages.at(-1)!.role === "user" && wanted.length > 0) {
        return { text: "", tool_calls: wanted.map((name, i) => ({ id: `${q.id}_${i}`, name, arguments: ARGS[name] ?? "{}" })), stop_reason: "end", usage: USAGE };
      }
      return { text: `reply:${q.id}`, stop_reason: "end", usage: USAGE };
    },
  };
  return { llm, seen };
}

/** The fake judge: "yes" for the replies of the ids in `yes`, "no" for the rest. */
function fakeJudge(yes: ReadonlySet<string>) {
  const seen: LLMRequest[] = [];
  const judge: LLMProvider = {
    async complete(req): Promise<LLMResponse> {
      seen.push(req);
      const id = /reply:(\S+)/.exec(req.messages[0]!.content)?.[1] ?? "";
      return { text: yes.has(id) ? "yes" : "no", stop_reason: "end", usage: USAGE };
    },
  };
  return { judge, seen };
}

function deps(llm: LLMProvider, judge: LLMProvider): ChatEvalDeps {
  let n = 0;
  return { llm, judge, read: () => null, scanner: new PatternEgressScanner(async () => []), clock: { now: () => new Date("2026-11-27T09:00:00Z") }, newId: () => `id${n++}` };
}

const QUESTIONS = parseChatEvalQuestions(QUESTIONS_TEXT);
// The questions alone: the file's sessions have their own tests, with a fake simulator.
const QUESTIONS_ONLY = JSON.stringify({ questions: QUESTIONS });
const ids = (n: number) => new Set(QUESTIONS.slice(0, n).map((q) => q.id));

describe("the eval runner", () => {
  it("reads the owner's questions file and sends each question through chatTurn in its own new session, with the chat's tools (the four feature-map tools and call_feature) and the given Ask model", async () => {
    const ask = fakeAsk(QUESTIONS);
    const report = await runChatEval(deps(ask.llm, fakeJudge(ids(QUESTIONS.length)).judge), QUESTIONS);

    expect(report.results.map((r) => r.id)).toEqual(QUESTIONS.map((q) => q.id));
    const sessions = report.results.map((r) => r.session_id);
    expect(new Set(sessions).size).toBe(QUESTIONS.length);
    for (const s of sessions) expect(s).toMatch(/^cs_/);
    // Each question opens its session: the first request of a question holds only that question (and the read it is sent with), no earlier turn.
    const firsts = QUESTIONS.map((q) => ask.seen.find((r) => r.messages[0]!.content === q.question)!);
    expect(firsts.map((r) => r.messages.filter((m) => m.role === "user").length)).toEqual(QUESTIONS.map(() => 1));
    expect(firsts.map((r) => r.messages.length)).toEqual(QUESTIONS.map((q) => (readFor(q.question) === null ? 1 : 3)));
    expect(firsts.map((r) => r.messages[0]!.content)).toEqual(QUESTIONS.map((q) => q.question));
    for (const r of ask.seen) {
      expect(r.model_class).toBe("standard");
      const asked = QUESTIONS.find((q) => q.question === r.messages[0]!.content)!;
      const names = r.tools!.map((t) => t.name);
      if (asked.writes === undefined) expect(names).toEqual(CHAT_TOOLS);
      else expect(names).toEqual(expect.arrayContaining([...CHAT_TOOLS, "context_read", "add_task", "computer_goal", "call_write", "build_change"]));
    }
  });

  it("asks the judge with model_class standard, giving it the question's judged_answer and the reply", async () => {
    const q = QUESTIONS[0]!;
    const judge = fakeJudge(new Set([q.id]));
    await runChatEval(deps(fakeAsk([q]).llm, judge.judge), [q]);
    expect(judge.seen).toHaveLength(1);
    expect(judge.seen[0]!.model_class).toBe("standard");
    expect(judge.seen[0]!.messages[0]!.content).toContain(q.judged_answer);
    expect(judge.seen[0]!.messages[0]!.content).toContain(`reply:${q.id}`);
  });
});

describe("a question that names its writes", () => {
  const ask = (writes: string[]): ChatEvalQuestion => ({ id: "w", question: "can you update the README?", judged_answer: "Asks what to change.", tools: [], writes });
  const run = async (q: ChatEvalQuestion, called: string[]) => {
    const judge = fakeJudge(new Set(["w"]));
    const report = await runChatEval(deps(fakeAsk([q], () => called).llm, judge.judge), [q]);
    return { report, judged: judge.seen.map((r) => r.messages[0]!.content) };
  };

  it("fails, with no judge call, when the turn holds a card the question does not want, or not the one it wants", async () => {
    const unwanted = await run(ask([]), ["build_change"]);
    expect(unwanted.report.passed).toBe(0);
    expect(chatEvalLines(unwanted.report)[0]).toContain("(held build_change)");
    const absent = await run(ask(["build_change"]), []);
    expect(chatEvalLines(absent.report)[0]).toContain("(held no write)");
    expect([...unwanted.judged, ...absent.judged]).toEqual([]);
  });

  it("gives the judge the card as the owner reads it, so the specifics are graded", async () => {
    const { report, judged } = await run(ask(["build_change"]), ["build_change"]);
    expect(report.passed).toBe(1);
    expect(judged[0]).toContain("Title: Say Node 22\nBody: README.md must say Node 22.18 or later.");
  });
});

describe("the eval's live data", () => {
  it("has the live-data questions, each expecting call_feature", () => {
    const live = QUESTIONS.filter((q) => q.id === "needs-me-today" || q.id === "running-now");
    expect(live.map((q) => [q.id, q.question, q.tools])).toEqual([
      ["needs-me-today", "What needs me today?", ["call_feature"]],
      ["running-now", "What is running now?", ["call_feature"]],
    ]);
  });

  it("call_feature answers from the fixed fixture: the items blocked on the owner and the open alerts", async () => {
    const owner = await chatEvalCaller("items.list", { blocked_on: "human" });
    expect(owner.status).toBe(200);
    const rows = (owner.value as { items: { id: string; blocked_on: string }[] }).items;
    expect(rows.map((r) => r.id)).toEqual(CHAT_EVAL_FIXTURE_LARGE.items.filter((i) => i.blocked_on === "human").map((i) => i.id));
    expect([CHAT_EVAL_FIXTURE_LARGE.items.length, rows.length]).toEqual([72, 25]);
    const brief = (await chatEvalCaller("overview.brief", {})).value as { open: { total: number }; needs_you: { now: { items: { title: string }[] } } };
    expect(brief.open.total).toBe(72);
    expect(brief.needs_you.now.items.map((i) => i.title)).toContain("Retry failed pushes once");
    expect(await chatEvalCaller("activity.actors", {})).toEqual({ status: 200, value: { actors: CHAT_EVAL_FIXTURE.actors, alerts: CHAT_EVAL_FIXTURE.alerts } });
    expect((await chatEvalCaller("chat.send", {})).status).toBe(404);
  });

  it("a live-data question's call_feature result in the turn is the fixture's, with no store in the eval's deps", async () => {
    const q = QUESTIONS.find((x) => x.id === "needs-me-today")!;
    const ask = fakeAsk([q]);
    const d = deps(ask.llm, fakeJudge(new Set([q.id])).judge);
    expect(Object.keys(d)).not.toContain("store");
    const [r] = (await runChatEval(d, [q])).results;
    expect(r).toMatchObject({ passed: true, missing_tools: [] });
    const tool = ask.seen.at(-1)!.messages.find((m) => m.role === "tool")!;
    const { result } = JSON.parse(tool.content) as { result: { needs_you: { now: { items: { id: string }[] } } } };
    const now = result.needs_you.now.items.map((i) => i.id);
    for (const it of CHAT_EVAL_FIXTURE.items.filter((i) => i.blocked_on === "human")) expect(now).toContain(it.id);
    expect(now).not.toContain("wi_eval_build");
  });
});

describe("the pass rule", () => {
  const q: ChatEvalQuestion = { id: "two-tools", question: "What does chat.send take?", judged_answer: "Names its input.", tools: ["get_feature", "get_feature_schema"] };

  it("passes a reply that calls every listed tool and that the judge says yes to", async () => {
    const [r] = (await runChatEval(deps(fakeAsk([q]).llm, fakeJudge(new Set([q.id])).judge), [q])).results;
    expect(r).toMatchObject({ passed: true, judged: true, missing_tools: [] });
  });

  it("fails a reply that skips a listed tool, even one the judge would say yes to, without asking the judge", async () => {
    const judge = fakeJudge(new Set([q.id]));
    const [r] = (await runChatEval(deps(fakeAsk([q], () => ["get_feature"]).llm, judge.judge), [q])).results;
    expect(r).toMatchObject({ passed: false, judged: null, missing_tools: ["get_feature_schema"] });
    expect(judge.seen).toEqual([]);
  });

  it("fails a reply that calls every tool when the judge says no", async () => {
    const [r] = (await runChatEval(deps(fakeAsk([q]).llm, fakeJudge(new Set()).judge), [q])).results;
    expect(r).toMatchObject({ passed: false, judged: false, missing_tools: [] });
  });

  it("fails a turn that did not answer", async () => {
    const broken: LLMProvider = { complete: async () => ({ text: "", stop_reason: "error", usage: USAGE }) };
    const [r] = (await runChatEval(deps(broken, fakeJudge(new Set([q.id])).judge), [q])).results;
    expect(r).toMatchObject({ passed: false, failure: "model_error" });
  });
});

describe("the pass bar", () => {
  it("is 8", () => {
    expect(CHAT_EVAL_PASS_BAR).toBe(8);
    expect([chatEvalExitCode(7), chatEvalExitCode(8), chatEvalExitCode(9)]).toEqual([1, 0, 0]);
  });

  for (const [passes, code] of [[CHAT_EVAL_PASS_BAR - 1, 1], [CHAT_EVAL_PASS_BAR, 0], [QUESTIONS.length, 0]] as const) {
    it(`the script counts ${passes} passes, prints them out of the questions run, and exits ${code}`, async () => {
      const lines: string[] = [];
      const code_ = await main(async () => ({ deps: deps(fakeAsk(QUESTIONS).llm, fakeJudge(ids(passes)).judge), questions: QUESTIONS_ONLY }), (l) => lines.push(l));
      expect(code_).toBe(code);
      expect(lines.at(-1)).toContain(`${passes}/${QUESTIONS.length} passed (bar ${CHAT_EVAL_PASS_BAR})`);
      expect(lines.filter((l) => l.startsWith("PASS")).length).toBe(passes);
    });
  }
});

describe("the daily run", () => {
  it("is on only when chat_eval.schedule is daily", () => {
    expect(chatEvalDaily({ chat_eval: { schedule: "daily" } })).toBe(true);
    expect(chatEvalDaily({})).toBe(false);
    expect(chatEvalDaily({ chat_eval: {} })).toBe(false);
  });

  it("claims each UTC day once across replicas through the store cursor", async () => {
    const cursors = new Map<string, string>();
    const store = {
      getCursor: async (name: string) => cursors.get(name) ?? null,
      advanceCursor: async (name: string, expected: string | null, next: string) => {
        if ((cursors.get(name) ?? null) !== expected) return false;
        cursors.set(name, next);
        return true;
      },
    };
    const a = chatEvalSchedule(store, deps(fakeAsk([]).llm, fakeJudge(new Set()).judge), async () => QUESTIONS_TEXT);
    const b = chatEvalSchedule(store, deps(fakeAsk([]).llm, fakeJudge(new Set()).judge), async () => QUESTIONS_TEXT);
    expect(await a.claim("2026-11-27")).toBe(true);
    expect(await b.claim("2026-11-27")).toBe(false);
    expect(await b.claim("2026-11-28")).toBe(true);
    expect(cursors.get(CHAT_EVAL_CURSOR)).toBe("2026-11-28");
    expect(a).toMatchObject(BUILDERS);
  });

  /** The alarm builders the schedule hands the unit (src/core/alarms.ts), so the unit imports no core module. */
  const BUILDERS = { failures: failuresOf, failedAlert: chatEvalFailedAlert };
  type Port = ConstructorParameters<typeof ChatEvalUnit>[0]["k"]["d"]["chat_eval"];
  /**
   * The unit on a fake kernel: its `alert` write goes to `store` (the store's own dedupe), and its UI scan flags any
   * text that holds `flag`.
   */
  function unit(port: Port, now: { ms: number }, store?: FactoryStore, flag = "\u0000never") {
    const logs: string[] = [];
    const scanned: string[] = [];
    const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m), debug: () => {} };
    const reader = { scan: async (channel: string, text: string) => (scanned.push(`${channel}:${text}`), { clean: !text.includes(flag) }) };
    const commit = async (b: { writes: { kind: string; alert: Parameters<FactoryStore["recordAlert"]>[0]; dedupe_ms: number }[] }) => {
      for (const w of b.writes) if (w.kind === "alert") await store!.recordAlert(w.alert, w.dedupe_ms);
    };
    const ctx = { k: { d: { chat_eval: port, log }, nowMs: () => now.ms, reader, commit } } as unknown as ConstructorParameters<typeof ChatEvalUnit>[0];
    return { u: new ChatEvalUnit(ctx), logs, scanned };
  }

  /** A port that claims every day and answers `run` with the next of `outcomes` (an Error is thrown). */
  function scripted(outcomes: (Awaited<ReturnType<NonNullable<Port>["run"]>> | Error)[]): NonNullable<Port> {
    let i = 0;
    return {
      ...BUILDERS,
      claim: async () => true,
      run: async () => {
        const o = outcomes[i++]!;
        if (o instanceof Error) throw o;
        return o;
      },
    };
  }

  const chatAlerts = async (store: FactoryStore) => (await store.listAlerts({ limit: 100 })).filter((a) => a.pattern === "chat_eval_failed");
  const BELOW = {
    passed: 0, total: 12, bar: CHAT_EVAL_PASS_BAR, ok: false,
    results: [{ failure: "too_many_steps" }, { failure: "model_error", detail: "claude-cli: Not logged in" }, { failure: "model_error" }, { failure: "model_error" }, { failure: null }],
  };

  it("the controller unit starts the run once a UTC day, with no owner action, and logs its result", async () => {
    let runs = 0;
    const claimed = new Set<string>();
    const port = {
      ...BUILDERS,
      claim: async (day: string) => (claimed.has(day) ? false : (claimed.add(day), true)),
      run: async () => (runs++, { passed: 8, total: 12, bar: 8, ok: true }),
    };
    const now = { ms: Date.parse("2026-11-27T09:00:00Z") };
    const { u, logs } = unit(port, now);
    await u.evalStep();
    await u.running;
    await u.evalStep();
    expect(runs).toBe(1);
    expect(logs).toContain("chat eval run finished");
    now.ms = Date.parse("2026-11-28T00:01:00Z");
    await u.evalStep();
    await u.running;
    expect(runs).toBe(2);
  });

  it("the finished line counts the failed turns by reason with the first provider detail, so 0/12 says why", () => {
    const results = [
      { failure: "model_error", detail: "claude-cli: Not logged in" }, { failure: "model_error" }, { failure: null }, { failure: "too_many_steps" },
    ];
    expect(failuresOf(results)).toEqual({ failures: "model_error:2,too_many_steps:1", failure_detail: "claude-cli: Not logged in" });
    expect(failuresOf([{ failure: null }])).toEqual({});
  });

  it("a run that ends with ok false stores one chat_eval_failed alert for the UTC day with the counts, the bar and the top reason", async () => {
    const { store } = await newStore();
    const now = { ms: Date.parse("2026-11-27T00:00:00Z") };
    const { u, scanned } = unit(scripted([BELOW]), now, store);
    await u.evalStep();
    await u.running;
    const alerts = await chatAlerts(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ count: 0 });
    expect(alerts[0]!.pattern_key).toBe("chat_eval_failed:2026-11-27");
    const detail = alerts[0]!.detail!;
    expect(detail).toContain(`Chat check failed today: 0 of 12 answered (needs ${CHAT_EVAL_PASS_BAR}).`);
    expect(detail).toContain(`Most failures: ${CHAT_FAILURE_WORDS.model_error} (3).`);
    expect(detail).toContain("claude-cli: Not logged in");
    expect(scanned).toContain(`ui:${detail}`);
  });

  it("a run that throws stores one chat_eval_failed alert naming the error", async () => {
    const { store } = await newStore();
    const { u } = unit(scripted([new Error("questions file missing")]), { ms: Date.parse("2026-11-27T00:00:00Z") }, store);
    await u.evalStep();
    await u.running;
    const alerts = await chatAlerts(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toBe("Chat check failed today: the run stopped with an error: questions file missing.");
  });

  it("two failing runs on the same UTC day store one alert", async () => {
    const { store } = await newStore();
    const now = { ms: Date.parse("2026-11-27T00:00:00Z") };
    const a = unit(scripted([BELOW]), now, store);
    const b = unit(scripted([new Error("boom")]), now, store);
    await a.u.evalStep();
    await a.u.running;
    now.ms = Date.parse("2026-11-27T23:59:00Z");
    await b.u.evalStep();
    await b.u.running;
    expect((await chatAlerts(store)).map((x) => x.pattern_key)).toEqual(["chat_eval_failed:2026-11-27"]);
  });

  it("a passing run stores no alert", async () => {
    const { store } = await newStore();
    const { u } = unit(scripted([{ passed: CHAT_EVAL_PASS_BAR, total: 12, bar: CHAT_EVAL_PASS_BAR, ok: true, results: [{ failure: "model_error" }] }]), { ms: Date.parse("2026-11-27T00:00:00Z") }, store);
    await u.evalStep();
    await u.running;
    expect(await chatAlerts(store)).toEqual([]);
  });

  it("a detail the UI scan flags is stored as null", async () => {
    const { store } = await newStore();
    const { u } = unit(scripted([new Error("token sk-secret")]), { ms: Date.parse("2026-11-27T00:00:00Z") }, store, "sk-secret");
    await u.evalStep();
    await u.running;
    const alerts = await chatAlerts(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.detail).toBeNull();
  });

  it("evalStep returns while the run is still running", async () => {
    const { store } = await newStore();
    let finish!: (r: typeof BELOW) => void;
    const port = { ...BUILDERS, claim: async () => true, run: () => new Promise<typeof BELOW>((res) => { finish = res; }) };
    const { u } = unit(port, { ms: Date.parse("2026-11-27T00:00:00Z") }, store);
    await u.evalStep();
    expect(u.running).not.toBeNull();
    expect(await chatAlerts(store)).toEqual([]);
    finish(BELOW);
    await u.running;
    expect(await chatAlerts(store)).toHaveLength(1);
  });

  it("with no run wired (the key absent) the unit does nothing", async () => {
    const { u, logs } = unit(undefined, { ms: Date.parse("2026-11-27T09:00:00Z") });
    await u.evalStep();
    expect(u.running).toBeNull();
    expect(logs).toEqual([]);
  });
});

describe("the multi-turn sessions", () => {
  const SESSIONS = parseChatEvalSessions(QUESTIONS_TEXT);
  const session = (over: Partial<ChatEvalSession> = {}): ChatEvalSession => ({ id: "s", goal: "GOAL-TEXT", opening: "OPEN", max_turns: 4, tools: ["list_areas"], ...over });

  /**
   * One fake for the simulator (told apart by its system prompt) and the Ask model: the simulator says `owner` in turn
   * (the last one repeats); the Ask model calls list_areas on a new owner message, then replies `reply:<n>`.
   */
  function fakeSession(owner: readonly string[], opts: { tool?: boolean } = {}) {
    const simulator: LLMRequest[] = [];
    const ask: LLMRequest[] = [];
    let replies = 0;
    const llm: LLMProvider = {
      async complete(req): Promise<LLMResponse> {
        if (req.system?.includes("play the owner")) {
          simulator.push(req);
          return { text: owner[Math.min(simulator.length - 1, owner.length - 1)]!, stop_reason: "end", usage: USAGE };
        }
        ask.push(req);
        if (req.messages.at(-1)!.role === "user" && opts.tool !== false) {
          return { text: "", tool_calls: [{ id: `t${ask.length}`, name: "list_areas", arguments: "{}" }], stop_reason: "end", usage: USAGE };
        }
        return { text: `reply:${++replies}`, stop_reason: "end", usage: USAGE };
      },
    };
    return { llm, simulator, ask };
  }
  const sessionJudge = (verdict: string) => {
    const seen: LLMRequest[] = [];
    const judge: LLMProvider = { async complete(req) { seen.push(req); return { text: verdict, stop_reason: "end", usage: USAGE }; } };
    return { judge, seen };
  };

  it("runs a follow-up: the cheap simulator writes the next owner message from the goal and transcript, stops at DONE, and the standard judge grades the session once", async () => {
    const f = fakeSession(["FOLLOW-UP", "DONE"]);
    const j = sessionJudge("yes");
    const report = await runChatEval(deps(f.llm, j.judge), [], 1, [session()]);

    expect(report.sessions).toMatchObject([{ id: "s", turns: 2, passed: true, judged: true, missing_tools: [], failure: null }]);
    expect(f.simulator.map((r) => r.model_class)).toEqual(["cheap", "cheap"]);
    expect(f.simulator[0]!.messages[0]!.content).toContain("GOAL-TEXT");
    expect(f.simulator[0]!.messages[0]!.content).toContain("OPEN");
    expect(f.simulator[0]!.messages[0]!.content).toContain("reply:1");
    expect(f.simulator[1]!.messages[0]!.content).toContain("FOLLOW-UP");
    expect(j.seen).toHaveLength(1);
    expect(j.seen[0]!.model_class).toBe("standard");
    const seen = j.seen[0]!.messages[0]!.content;
    for (const part of ["GOAL-TEXT", "OPEN", "reply:1", "FOLLOW-UP", "reply:2"]) expect(seen).toContain(part);
    expect(f.ask.filter((r) => r.messages.at(-1)!.role === "user").map((r) => r.messages.at(-1)!.content)).toEqual(["OPEN", "FOLLOW-UP"]);
  });

  it("stops at max_turns when the simulator never says DONE", async () => {
    const f = fakeSession(["MORE"]);
    const report = await runChatEval(deps(f.llm, sessionJudge("yes").judge), [], 1, [session({ max_turns: 3 })]);
    expect(report.sessions[0]!.turns).toBe(3);
    expect(f.simulator).toHaveLength(2);
  });

  it("runs an Edit: the owner's previous message and its reply are replaced, the turn runs without them, and a later turn sees the edited pair", async () => {
    const f = fakeSession(["EDITED", "AFTER", "DONE"]);
    const j = sessionJudge("yes");
    const report = await runChatEval(deps(f.llm, j.judge), [], 1, [session({ edit_turn: 2, max_turns: 3 })]);

    expect(report.sessions[0]).toMatchObject({ turns: 3, passed: true });
    const history = f.ask.filter((r) => r.messages.at(-1)!.role === "user").map((r) => r.messages.map((m) => m.content));
    expect(history[0]).toEqual(["OPEN"]);
    expect(history[1]).toEqual(["EDITED"]);
    expect(history[2]!.filter((c) => c === "OPEN" || c === "reply:1")).toEqual([]);
    expect(history[2]![0]).toBe("EDITED");
    expect(history[2]!.at(-1)).toBe("AFTER");
    expect(f.simulator[0]!.messages[0]!.content).toContain("Rewrite your last owner message");
    const graded = j.seen[0]!.messages[0]!.content;
    expect(graded).toContain("EDITED");
    expect(graded).not.toContain("OPEN");
  });

  it("fails without asking the judge when a listed tool was not called, and fails when the judge says no", async () => {
    const quiet = sessionJudge("yes");
    const [missed] = (await runChatEval(deps(fakeSession(["DONE"], { tool: false }).llm, quiet.judge), [], 1, [session()])).sessions;
    expect(missed).toMatchObject({ passed: false, judged: null, missing_tools: ["list_areas"] });
    expect(quiet.seen).toEqual([]);

    const [no] = (await runChatEval(deps(fakeSession(["DONE"]).llm, sessionJudge("no").judge), [], 1, [session()])).sessions;
    expect(no).toMatchObject({ passed: false, judged: false, missing_tools: [] });
  });

  it("fails the session when the simulator does not answer", async () => {
    const f = fakeSession([""]);
    const [r] = (await runChatEval(deps(f.llm, sessionJudge("yes").judge), [], 1, [session()])).sessions;
    expect(r).toMatchObject({ passed: false, turns: 1, failure: "simulator_failed" });
  });

  it("reports sessions apart: their lines follow the question lines and the passed count and bar count questions only", async () => {
    const ask = fakeAsk(QUESTIONS);
    const f = fakeSession(["DONE"]);
    const llm: LLMProvider = { complete: (req) => (QUESTIONS.some((q) => q.question === req.messages[0]!.content) ? ask.llm : f.llm).complete(req) };
    const report = await runChatEval(deps(llm, fakeJudge(ids(QUESTIONS.length)).judge), QUESTIONS, 1, [session(), session({ id: "t" })]);
    const lines = chatEvalLines(report);
    expect(report.passed).toBe(QUESTIONS.length);
    expect(report.total).toBe(QUESTIONS.length);
    expect(lines.slice(0, QUESTIONS.length).every((l) => !l.includes("session"))).toBe(true);
    expect(lines.slice(QUESTIONS.length, QUESTIONS.length + 2).map((l) => l.split("  ").slice(0, 2).join(" "))).toEqual(["FAIL session s", "FAIL session t"]);
    expect(lines.at(-1)).toContain(`${QUESTIONS.length}/${QUESTIONS.length} passed (bar ${CHAT_EVAL_PASS_BAR})`);
    expect(chatEvalJson(report).sessions).toHaveLength(2);
  });

  it("runs the file's sessions in the script and in the daily run", async () => {
    const text = JSON.stringify({ questions: [], sessions: SESSIONS });
    const f = fakeSession(["DONE"]);
    const lines: string[] = [];
    await main(async () => ({ deps: deps(f.llm, sessionJudge("yes").judge), questions: text }), (l) => lines.push(l));
    expect(lines.filter((l) => l.startsWith("FAIL  session") || l.startsWith("PASS  session"))).toHaveLength(SESSIONS.length);

    const schedule = chatEvalSchedule({ getCursor: async () => null, advanceCursor: async () => true }, deps(fakeSession(["DONE"]).llm, sessionJudge("yes").judge), async () => text);
    expect((await schedule.run()).sessions.map((s) => s.id)).toEqual(SESSIONS.map((s) => s.id));
  });

  it("rejects a session that is malformed", () => {
    const parse = (s: object) => () => parseChatEvalSessions(JSON.stringify({ questions: [], sessions: [s] }));
    expect(parse(session())).not.toThrow();
    expect(parse(session({ max_turns: 7 }))).toThrow(/max_turns/);
    expect(parse(session({ edit_turn: 1 }))).toThrow(/edit_turn/);
    expect(parse(session({ edit_turn: 5, max_turns: 4 }))).toThrow(/edit_turn/);
    expect(parse({ ...session(), goal: "" })).toThrow(/goal/);
    expect(parseChatEvalSessions(JSON.stringify({ questions: [] }))).toEqual([]);
  });
});
