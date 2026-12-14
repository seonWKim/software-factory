// The chat's history window (design 04-chat-agent, src/core/chat-history.ts): a token budget estimated as characters
// / 4, applied before each model call of a chat turn. No live model call: a fake provider records each request.

import { describe, expect, it } from "vitest";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker } from "../src/core/chat-agent-tools.js";
import {
  CHAT_HISTORY_BUDGET_TOKENS, CHAT_SUMMARY_PREFIX, CHAT_TOOL_RESULT_MAX_CHARS, estimateTokens, windowHistory,
} from "../src/core/chat-history.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { NewChatMessage } from "../src/interfaces/factory-store.js";
import type { LLMMessage, LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";

const USAGE = { input_tokens: 3, output_tokens: 2, cost_usd: 0.01 };
const BUDGET_CHARS = CHAT_HISTORY_BUDGET_TOKENS * 4;

/** A fake provider: the summary call (no tools) answers SUMMARY, a chat call answers `reply`; every request is kept. */
function fakeLLM(reply = "Done."): LLMProvider & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  return {
    name: "fake",
    calls,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      calls.push(req);
      return { text: req.tools ? reply : "The owner asked about runs.", stop_reason: "end", usage: USAGE };
    },
  } as LLMProvider & { calls: LLMRequest[] };
}

/** One old turn: a question, a tool call, its result of `resultChars`, the answer. */
function oldTurn(n: number, resultChars: number): LLMMessage[] {
  return [
    { role: "user", content: `question ${n}` },
    { role: "assistant", content: "", tool_calls: [{ id: `call_${n}`, name: "list_features", arguments: "{}" }] },
    { role: "tool", content: "r".repeat(resultChars), tool_call_id: `call_${n}` },
    { role: "assistant", content: `answer ${n} ${"a".repeat(2000)}` },
  ];
}

const session = (turns: number, resultChars: number): LLMMessage[] => [
  ...Array.from({ length: turns }, (_, i) => oldTurn(i, resultChars)).flat(),
  { role: "user", content: "the current question" },
];

/** Every tool message follows the assistant message that called it, with nothing else between. */
function pairsWhole(messages: readonly LLMMessage[]): void {
  messages.forEach((m, i) => {
    if (m.role !== "tool") return;
    let j = i - 1;
    while (messages[j]?.role === "tool") j--;
    expect(messages[j]?.tool_calls?.map((c) => c.id)).toContain(m.tool_call_id);
  });
  for (const m of messages) for (const c of m.tool_calls ?? []) expect(messages.some((t) => t.tool_call_id === c.id)).toBe(true);
}

describe("windowHistory", () => {
  it("estimates tokens as characters divided by four", () => {
    expect(estimateTokens([{ role: "user", content: "x".repeat(40) }])).toBe(10);
  });

  it("sends a session under the budget unchanged, with no summary call", async () => {
    const llm = fakeLLM();
    const messages = session(2, 100);
    const w = await windowHistory(llm, messages);
    expect(w.messages).toEqual(messages);
    expect(llm.calls).toEqual([]);
  });

  it("trims old large tool results before any whole turn is dropped", async () => {
    const llm = fakeLLM();
    // Three turns whose tool results alone pass the budget; trimmed, they fit.
    const messages = session(3, Math.ceil(BUDGET_CHARS / 3) + 10);
    expect(estimateTokens(messages)).toBeGreaterThan(CHAT_HISTORY_BUDGET_TOKENS);
    const w = await windowHistory(llm, messages);
    expect(w.messages).toHaveLength(messages.length);
    expect(w.messages.map((m) => m.role)).toEqual(messages.map((m) => m.role));
    for (const m of w.messages.filter((x) => x.role === "tool")) {
      expect(m.content.startsWith("r".repeat(CHAT_TOOL_RESULT_MAX_CHARS))).toBe(true);
      expect(m.content).toContain("[trimmed:");
    }
    expect(llm.calls).toEqual([]);
    expect(estimateTokens(w.messages)).toBeLessThanOrEqual(CHAT_HISTORY_BUDGET_TOKENS);
  });

  it("keeps a long session under the budget: the first message, one cheap summary, whole recent turns", async () => {
    const llm = fakeLLM();
    const messages = session(80, 1500);
    expect(estimateTokens(messages)).toBeGreaterThan(CHAT_HISTORY_BUDGET_TOKENS);
    const w = await windowHistory(llm, messages);
    expect(estimateTokens(w.messages)).toBeLessThanOrEqual(CHAT_HISTORY_BUDGET_TOKENS);
    expect(w.messages[0]).toEqual(messages[0]);
    const summaries = w.messages.filter((m) => m.content.startsWith(CHAT_SUMMARY_PREFIX));
    expect(summaries).toEqual([{ role: "assistant", content: `${CHAT_SUMMARY_PREFIX}The owner asked about runs.` }]);
    expect(w.messages[1]).toBe(summaries[0]);
    expect(w.messages[2]?.role).toBe("user");
    expect(w.messages.at(-1)).toEqual(messages.at(-1));
    pairsWhole(w.messages);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.model_class).toBe("cheap");
    expect(llm.calls[0]?.tools).toBeUndefined();
    expect(llm.calls[0]?.messages[0]?.content).toContain("question 1");
    expect(w.usage).toEqual(USAGE);
  });

  it("never splits a tool call from its result at the window edge, whatever the result sizes", async () => {
    for (const size of [10, 900, 1999, 2500, 7000]) {
      const w = await windowHistory(fakeLLM(), session(60, size));
      pairsWhole(w.messages);
      expect(w.messages[2]?.role).toBe("user");
    }
  });

  it("summarizes the same dropped messages once with a shared cache", async () => {
    const llm = fakeLLM();
    const cache = new Map<number, string>();
    const messages = session(80, 1500);
    await windowHistory(llm, messages, cache);
    await windowHistory(llm, messages, cache);
    expect(llm.calls).toHaveLength(1);
  });
});

describe("the window in chatTurn", () => {
  it("is applied before the model call: a long stored session reaches the model under the budget, first message kept", async () => {
    const store = new SqlFactoryStore(new SqliteDriver(":memory:"), new FakeClock());
    await store.migrate();
    try {
      const stored: NewChatMessage[] = session(80, 1500).slice(0, -1).map(({ images: _none, ...m }, seq) => ({ seq, ...m }));
      expect(await store.appendChatMessages("s1", stored)).toBe(true);
      const llm = fakeLLM("Here.");
      const d: ChatDeps = {
        store, llm, broker: new ChatToolBroker([]), clock: new FakeClock(), scanner: new PatternEgressScanner(async () => []), newTurnId: () => "ct_1",
      };
      expect(await chatTurn(d, "s1", "the current question")).toEqual({ ok: true, cost_usd: 0.02, reply: "Here." });
      const chat = llm.calls.filter((c) => c.tools);
      expect(chat).toHaveLength(1);
      const sent = chat[0]!.messages;
      expect(estimateTokens(sent)).toBeLessThanOrEqual(CHAT_HISTORY_BUDGET_TOKENS);
      expect(sent[0]?.content).toBe("question 0");
      expect(sent[1]?.content.startsWith(CHAT_SUMMARY_PREFIX)).toBe(true);
      expect(sent.at(-1)).toEqual({ role: "user", content: "the current question" });
      const summary = llm.calls.find((c) => !c.tools);
      expect(summary?.model_class).toBe("cheap");
      // The stored session is unchanged: the window is per call.
      expect((await store.listChatMessages("s1")).filter((m) => m.content.startsWith(CHAT_SUMMARY_PREFIX))).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
