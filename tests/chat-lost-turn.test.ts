// An answered chat turn is never lost to another writer of its session (design 04-chat-agent, "Storing the session"):
// a Needs-you notice, another tab or another worker that stores messages while the turn runs. A fake provider whose
// call does the other write, so each race is exact; SQLite stores on one file, one per worker; no live model call.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHAT_TURN_TOKEN_BUDGET, type ChatDeps, chatTurn, continueChatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker } from "../src/core/chat-agent-tools.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { chatNotifyTarget } from "../src/outbound/targets/chat-notify.js";
import type { LLMResponse } from "../src/shared/llm-provider.js";
import { cleanScanner } from "./helpers/fakes/config.js";

const usage = { input_tokens: 1, output_tokens: 1, cost_usd: 0.01 };
const says = (text: string): LLMResponse => ({ text, stop_reason: "end", usage });
/** Calls a stopped turn makes: each `reads` call spends this share of the token budget. */
const CALLS = 6;
const reads = (n: number): LLMResponse => ({ text: "", tool_calls: [{ id: `c_${n}`, name: "nope", arguments: "{}" }], stop_reason: "end", usage: { input_tokens: CHAT_TURN_TOKEN_BUDGET / CALLS, output_tokens: 0, cost_usd: 0.01 } });

/** Two workers' stores on one file, with the session's first turn answered: "Hi", "Hello.". */
async function session() {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const file = join(mkdtempSync(join(tmpdir(), "sf-chat-lost-")), "f.db");
  const [store, other] = [new SqlFactoryStore(new SqliteDriver(file), clock), new SqlFactoryStore(new SqliteDriver(file), clock)];
  await store.migrate();
  let n = 0;
  const deps = (complete: () => Promise<LLMResponse>, on = store): ChatDeps => ({
    store: on, llm: { complete }, broker: new ChatToolBroker([]), scanner: cleanScanner, clock, newTurnId: () => `ct_${++n}`,
  });
  await store.startChatTurn("t1", "s1");
  await chatTurn(deps(async () => says("Hello.")), "s1", "Hi");
  const notice = () => chatNotifyTarget(other).deliverBatch!([{ args: { title: "Plan A", work_item_id: "wi_a" } }] as never);
  const said = async () => (await store.listChatMessages("s1")).map((m) => (m.content.includes("Needs you") ? "NOTICE" : m.role === "assistant" && m.tool_calls ? "CALL" : m.role === "tool" ? "RESULT" : m.content));
  return { store, other, deps, notice, said };
}

describe("an owner's turn while another writer appends to its session", () => {
  it("a notice during a turn with a tool call: the question, its steps and the answer are stored together, after the notice", async () => {
    const { deps, notice, said } = await session();
    let step = 0;
    const r = await chatTurn(deps(async () => {
      if (++step === 1) return reads(1);
      await notice();
      return says("Two plans.");
    }), "s1", "What needs me?");
    expect(r).toMatchObject({ ok: true, reply: "Two plans." });
    expect(await said()).toEqual(["Hi", "Hello.", "NOTICE", "What needs me?", "CALL", "RESULT", "Two plans."]);
  });

  it("two tabs on two workers asking different questions at once both keep their answer", async () => {
    const { store, other, deps, said } = await session();
    const inner = async () => {
      await chatTurn(deps(async () => says("B."), other), "s1", "b?");
      return says("A.");
    };
    expect(await chatTurn(deps(inner, store), "s1", "a?")).toMatchObject({ ok: true });
    expect(await said()).toEqual(["Hi", "Hello.", "b?", "B.", "a?", "A."]);
  });

  it("the same turn sent twice at once is stored once, also with a notice between; asked again later, it is a new turn", async () => {
    const { other, deps, notice, said } = await session();
    const twice = await chatTurn(deps(async () => {
      await chatTurn(deps(async () => says("First."), other), "s1", "a?");
      await notice();
      return says("Second.");
    }), "s1", "a?");
    expect(twice).toEqual({ ok: false, reason: "seq_taken" });
    expect(await said()).toEqual(["Hi", "Hello.", "a?", "First.", "NOTICE"]);
    expect(await chatTurn(deps(async () => says("Again.")), "s1", "a?")).toMatchObject({ ok: true });
    expect((await said()).slice(-2)).toEqual(["a?", "Again."]);
  });

  it("an Edit removes only the turn it replaces: a notice after that turn, and a turn another tab stored meanwhile, stay", async () => {
    const { other, deps, notice, said } = await session();
    await chatTurn(deps(async () => says("Wrong.")), "s1", "wrong?");
    await notice();
    const r = await chatTurn(deps(async () => {
      await chatTurn(deps(async () => says("B."), other), "s1", "b?");
      return says("Right.");
    }), "s1", "right?", [], { replace_last_turn: true });
    expect(r).toMatchObject({ ok: true });
    expect(await said()).toEqual(["Hi", "Hello.", "NOTICE", "b?", "B.", "right?", "Right."]);
  });

  it("a stopped turn continues past a notice stored before and during it", async () => {
    const { deps, notice, said } = await session();
    const stopped = await chatTurn(deps(async () => reads(1)), "s1", "a?");
    if (stopped.ok || !stopped.trajectory) throw new Error("not stopped");
    await notice();
    const r = await continueChatTurn(deps(async () => {
      await notice();
      return says("A.");
    }), "s1", "ct_2", stopped.trajectory);
    expect(r).toMatchObject({ ok: true, reply: "A." });
    expect((await said()).slice(0, 5)).toEqual(["Hi", "Hello.", "NOTICE", "NOTICE", "a?"]);
    expect((await said()).at(-1)).toBe("A.");
    expect(await said()).toHaveLength(5 + CALLS * 2 + 1);
  });
});
