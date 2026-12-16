// add_task looks for open work before it adds a task (design 04-chat-status).
import { describe, expect, it } from "vitest";
import { readFeatureMap } from "../src/api/feature-map.js";
import { buildRegistry } from "../src/api/registry.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, featureMapTools } from "../src/core/chat-agent-tools.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { issue, newStore, system } from "./helpers/store.js";

const scanner = new PatternEgressScanner(async () => []);
const broker = () => new ChatToolBroker(featureMapTools((p) => readFeatureMap(buildRegistry([]), p)));
const WORDS = "list past chat sessions to pick and continue";

/** A model that calls add_task with `args`, then answers `reply`. */
function adder(args: Record<string, unknown>, reply: string): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const done = req.messages.at(-1)!.role === "tool";
      const step: Pick<LLMResponse, "text" | "tool_calls"> = done ? { text: reply } : { text: "", tool_calls: [{ id: `c_${seen.length}`, name: "add_task", arguments: JSON.stringify(args) }] };
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...step };
    },
  };
}

async function setup(turn = "ct_1") {
  const { store } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("full"), actor: "local:owner" });
  const { item } = await store.createWorkItem({ ...issue(1), title: "Chat: a list of recent chats" }, system);
  const deps = (llm: LLMProvider): ChatDeps => ({ store, llm, broker: broker(), scanner, clock: new FakeClock("2026-12-13T09:00:00.000Z"), newTurnId: () => turn });
  return { store, deps, item };
}

const toolResult = (llm: { seen: LLMRequest[] }) => JSON.parse(llm.seen[1]!.messages.find((m) => m.role === "tool")!.content);

describe("add_task and open work", () => {
  it("stores no task when an open item covers the words, and the reply names the item", async () => {
    const { store, deps, item } = await setup();
    const llm = adder({ words: `Chat page: ${WORDS} recent chats` }, "Nothing added.");
    const r = await chatTurn(deps(llm), "s1", "add a task: chats list");
    expect(await store.listTasks(100)).toEqual([]);
    const result = toolResult(llm);
    expect(result.outcome).toBe("open_work");
    expect(result.open[0]).toMatchObject({ kind: "item", id: item.id, title: "Chat: a list of recent chats" });
    expect(r.ok && r.reply).toContain(`Already open: ${item.id}`);
  });

  it("anyway true adds the task", async () => {
    const { store, deps } = await setup();
    const llm = adder({ words: "recent chats list", anyway: true }, "Added.");
    await chatTurn(deps(llm), "s1", "add a task: recent chats");
    expect((await store.listTasks(100)).map((t) => t.id)).toEqual(["tk_ct_1"]);
    expect(toolResult(llm).outcome).toBe("added");
  });

  it("one common word is no likeness: the to-do is added at once", async () => {
    const { store, deps } = await setup();
    const llm = adder({ words: "book the chat with the landlord" }, "Added.");
    await chatTurn(deps(llm), "s1", "add a task: book the chat with the landlord");
    expect(toolResult(llm).outcome).toBe("added");
    expect(await store.listTasks(100)).toHaveLength(1);
  });

  it("when the model adds it anyway in the same turn, the reply does not list the open work", async () => {
    const { store, deps } = await setup();
    const words = "recent chats list for mum";
    let n = 0;
    const llm: LLMProvider = {
      async complete() {
        n++;
        const step: Pick<LLMResponse, "text" | "tool_calls"> = n > 2 ? { text: "Added." } : { text: "", tool_calls: [{ id: `c_${n}`, name: "add_task", arguments: JSON.stringify({ words, anyway: n === 2 }) }] };
        return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...step };
      },
    };
    const r = await chatTurn(deps(llm), "s1", `add a task: ${words}`);
    expect(await store.listTasks(100)).toHaveLength(1);
    expect(r.ok && r.reply).not.toContain("Already open");
  });

  it("a retry of the same turn is not blocked by its own task", async () => {
    const { store, deps } = await setup("ct_same");
    await chatTurn(deps(adder({ words: "recent chats list", anyway: true }, "Added.")), "s1", "add a task: x");
    const llm = adder({ words: "recent chats list" }, "Again.");
    await chatTurn(deps(llm), "s2", "add a task: x");
    expect(toolResult(llm).open.map((o: { id: string }) => o.id)).not.toContain("tk_ct_same");
    expect((await store.listTasks(100)).map((t) => t.id)).toEqual(["tk_ct_same"]);
  });

  it("an added task's result says what happens next for a plain task", async () => {
    const { deps } = await setup();
    const llm = adder({ words: "call the bank tomorrow" }, "Added.");
    await chatTurn(deps(llm), "s1", "add a task: call the bank");
    const result = toolResult(llm);
    expect(result.outcome).toBe("added");
    expect(result.next).toMatch(/plain task/i);
    expect(result.next).toMatch(/does not build it until the owner builds it/);
  });

  it("CHAT_SYSTEM says a plain task is not built and what to do on open_work", () => {
    expect(CHAT_SYSTEM).toMatch(/plain task the factory does not build until the owner builds it/);
    expect(CHAT_SYSTEM).toMatch(/If a candidate covers the request, name it by id and title/);
    expect(CHAT_SYSTEM).toMatch(/If none does, call add_task again with anyway true/);
    expect(CHAT_SYSTEM).toMatch(/offer to add a task, never to file an issue|never an issue on the forge or in the factory/);
  });
});
