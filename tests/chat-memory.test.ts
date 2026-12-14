// The chat's memory (design 04-chat-agent): each turn's system prompt holds the promoted rules and the owner's last
// decisions under a fixed size, "remember this" files one rule candidate through rules.remember (held like any chat
// write), and a turn with the memory off carries no block. Fakes only: a scripted model, a fake ledger, the test store.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readFeatureMap } from "../src/api/feature-map.js";
import { buildRegistry } from "../src/api/registry.js";
import { CHAT_REMEMBER, CHAT_WRITES, permissionGate } from "../src/core/authorize.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, featureMapTools } from "../src/core/chat-agent-tools.js";
import { CHAT_MEMORY_MAX_TOKENS, type MemoryDecision, type MemoryRule, buildChatMemory, rulesOfList } from "../src/core/chat-memory.js";
import { baseFromConfig } from "../src/core/settings.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { TacitLedger, TacitPushback } from "../src/interfaces/tacit-ledger.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { RULE_REMEMBER_PATH, RULE_WRITES } from "../src/ui/rules-api.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner@example.com" as UserId;
const scanner = new PatternEgressScanner(async () => []);
const broker = () => new ChatToolBroker(featureMapTools((p) => readFeatureMap(buildRegistry([]), p)));
const rule = (n: number): MemoryRule => ({ name: `R${n}`, default: `rule ${n} ${"x".repeat(300)}`, exceptions: null });
const decision = (n: number): MemoryDecision => ({ command: "approve", item: `wi_${n}`, note: `note ${n} ${"y".repeat(300)}`, created_at: `2026-12-${String(10 + (n % 10)).padStart(2, "0")}T09:00:00.000Z` });

/** A model that records its requests and answers once; with `words` it first calls remember_rule. */
function model(words?: string): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const usage = { input_tokens: 1, output_tokens: 1, cost_usd: 0 };
      if (words !== undefined && req.messages.at(-1)!.role !== "tool") {
        return { stop_reason: "end", usage, text: "", tool_calls: [{ id: "c1", name: "remember_rule", arguments: JSON.stringify({ words }) }] };
      }
      return { stop_reason: "end", usage, text: "ok" };
    },
  };
}

describe("buildChatMemory", () => {
  it("lists the promoted rules first, then the decisions", () => {
    const block = buildChatMemory([rule(1)], [decision(1)]);
    expect(block.indexOf("R1")).toBeGreaterThan(-1);
    expect(block.indexOf("R1")).toBeLessThan(block.indexOf("wi_1"));
    expect(block).toContain("note 1");
  });

  it("stays under the cap, dropping the oldest decisions first, then the oldest rules", () => {
    const rules = Array.from({ length: 12 }, (_, i) => rule(i + 1));
    const decisions = Array.from({ length: 10 }, (_, i) => decision(i + 1)); // newest first
    const block = buildChatMemory(rules, decisions);
    expect(Math.ceil(block.length / 4)).toBeLessThanOrEqual(CHAT_MEMORY_MAX_TOKENS);
    expect(block).toContain("wi_1:");
    expect(block).not.toContain("wi_10:");
    // Decisions go before any rule: with decisions gone, only then do the oldest rules.
    const many = Array.from({ length: 40 }, (_, i) => rule(i + 1));
    const trimmed = buildChatMemory(many, decisions);
    expect(Math.ceil(trimmed.length / 4)).toBeLessThanOrEqual(CHAT_MEMORY_MAX_TOKENS);
    expect(trimmed).not.toContain("wi_1:");
    expect(trimmed).toContain("R40:");
    expect(trimmed).not.toContain("R1:");
  });

  it("is empty with nothing to remember, and reads rules from a rules.list answer", () => {
    expect(buildChatMemory([], [])).toBe("");
    expect(rulesOfList({ applied: { rules: [{ name: "A", default: "d", exceptions: null }, { id: null }] } })).toEqual([{ name: "A", default: "d", exceptions: null }]);
    expect(rulesOfList(null)).toEqual([]);
  });
});

describe("the turn's prompt", () => {
  async function setup(mode?: string) {
    const { store } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
    if (mode) await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: "local:owner" });
    const remembered: unknown[] = [];
    const deps = (llm: LLMProvider, extra: Partial<ChatDeps> = {}): ChatDeps => ({
      store, llm, broker: broker(), scanner, clock: new FakeClock("2026-12-13T09:00:00.000Z"), newTurnId: () => "ct_1",
      remember: { owner: OWNER, remember: async (i) => { remembered.push(i); return { status: 200, value: { session: `chat_${i.turn_id}` } }; } }, ...extra,
    });
    return { store, deps, remembered };
  }

  it("holds the block on every model call when the memory is on, and none when it is off", async () => {
    const { deps } = await setup();
    const block = buildChatMemory([rule(1)], [decision(1)]);
    const on = model();
    await chatTurn(deps(on, { memory: async () => block }), "s1", "hello");
    expect(on.seen[0]!.system).toContain(block);
    const off = model();
    await chatTurn(deps(off), "s2", "hello");
    expect(off.seen[0]!.system).not.toContain("What the factory remembers");
  });

  it("remember this files one candidate in full mode, as a write the gate allows", async () => {
    const { deps, remembered } = await setup("full");
    const llm = model("always run the tests first");
    const r = await chatTurn(deps(llm), "s1", "remember this: always run the tests first");
    expect(r.ok).toBe(true);
    expect(remembered).toEqual([{ pushback: "always run the tests first", turn_id: "ct_1" }]);
    expect(CHAT_WRITES).toContainEqual(CHAT_REMEMBER);
  });

  it("runs in ask_irreversible (a candidate is reversible) and is held in ask_all", async () => {
    const irreversible = await setup("ask_irreversible");
    await chatTurn(irreversible.deps(model("be brief")), "s1", "remember this");
    expect(irreversible.remembered).toHaveLength(1);
    const all = await setup("ask_all");
    const r = await chatTurn(all.deps(model("be brief")), "s1", "remember this");
    expect(all.remembered).toHaveLength(0);
    expect(r.ok && r.held?.map((h) => h.tool)).toEqual(["remember_rule"]);
    expect(permissionGate({ mode: "ask_all", reversible: true, origin: "agent", in_chat_turn: true, command: CHAT_REMEMBER.command, chat_tool: CHAT_REMEMBER.tool }).outcome).toBe("hold");
  });
});

describe("recentDecisions", () => {
  it("gives the owner's rows with their notes, newest first, never an agent's", async () => {
    const { store } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
    await store.appendCliCommand({ key: "cli:a", actor: "local:owner", command: "approve", args: { item: "wi_1", note: "ship it" }, write_origin: "human_command" });
    await store.appendCliCommand({ key: "cli:b", actor: "local:owner", command: "approve", args: { item: "wi_2" }, write_origin: "agent" });
    await store.appendCliCommand({ key: "cli:c", actor: "local:owner", command: "note", args: { item: "wi_3", text: "later" }, write_origin: "human_command" });
    const rows = await store.recentDecisions(10);
    expect(rows.map((r) => [r.command, r.item, r.note])).toEqual([["note", "wi_3", "later"], ["approve", "wi_1", "ship it"]]);
    expect(await store.recentDecisions(1)).toHaveLength(1);
  });
});

describe("rules.remember", () => {
  it("captures the words as a pushback in session chat_<turn id> with an empty proposal, and promotes nothing", async () => {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    await store.claimOwner(OWNER);
    const captured: TacitPushback[] = [];
    const ledger: TacitLedger = {
      enabled: true, capture: async (p) => { captured.push(p); }, pending: async () => [], show: async () => null, verdict: async () => { throw new Error("no verdict"); }, rules: async () => [],
    };
    const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
    const d: PauseDeps = {
      store, scanner, clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses,
      settings: { base: baseFromConfig(config), repo: config.repo, actor: OWNER, resolveProject: async () => null, csrfToken: pauses.csrfToken, integrations: [] },
      tacit: { ledger, settings: { refresh: async () => {}, values: () => ({ integrations: {} }) }, home: () => ({ path: "/h", missing: null, homes: [] }) },
    };
    const run = RULE_WRITES[RULE_REMEMBER_PATH]!;
    expect((await run(d, pauses, { pushback: "  ", turn_id: "ct_1" })).status).toBe(400);
    const ok = await run(d, pauses, { pushback: "use tabs", turn_id: "ct_1" });
    expect(ok).toEqual({ status: 200, value: { session: "chat_ct_1" } });
    expect(captured).toEqual([{ session: "chat_ct_1", proposal: "", pushback: "use tabs" }]);
  });
});

describe("the agents home", () => {
  it("is never opened by the chat: its files only open under the ledger plugin", () => {
    for (const f of ["src/core/chat-memory.ts", "src/core/chat-agent.ts", "src/core/chat-agent-tools.ts"]) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
      expect(src, f).not.toMatch(/from "node:fs|\.agents|AGENTS_HOME|agents-home/);
    }
  });
});
