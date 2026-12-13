// The chat asks before it holds a change nobody described, and a held card says what it holds (design 04-chat-agent,
// 09-dashboard-chat). What the live model does with a bare request is the eval's (tests/chat-eval/owner-questions.json);
// here are the parts code decides: build_change's refusal, the card's body, and the same card from a stored chat.

import { describe, expect, it } from "vitest";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { HELD_FOR_CONFIRM } from "../src/core/chat-tool-call.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { ChatToolBroker } from "../src/core/chat-agent-tools.js";
import { heldInReplies } from "../src/core/chat-held.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner" as UserId;
const TITLE = "Name the port in the README";
const BODY = "Add the dashboard's port (4310) to README.md, under Start.\nThe owner could not find it.";

async function setup() {
  const clock = new FakeClock("2026-12-13T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("ask_all"), actor: OWNER });
  let turns = 0;
  /** One stored turn, as chat.send runs it: the model calls `tool` once, then replies. */
  const turn = async (tool: string | null, input: unknown = {}, opts: Parameters<typeof chatTurn>[4] = {}) => {
    const id = `ct_${++turns}`;
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = {
      complete: async (req) => {
        seen.push(req);
        const call = tool !== null && req.messages.at(-1)!.role !== "tool";
        return { text: call ? "" : `Reply ${id}.`, ...(call && { tool_calls: [{ id: `c_${id}`, name: tool, arguments: JSON.stringify(input) }] }), stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } };
      },
    };
    const deps: ChatDeps = { store, llm, broker: new ChatToolBroker([]), scanner: new PatternEgressScanner(async () => []), clock, newTurnId: () => id, project: async () => "github:github.com:1" };
    await store.startChatTurn(id, "s1");
    clock.advance(1000);
    const result = await chatTurn(deps, "s1", `message ${id}`, [], opts);
    clock.advance(1000);
    await store.finishChatTurn(id, "answered", null);
    clock.advance(1000);
    const told = seen[1]?.messages.findLast((m) => m.role === "tool")?.content;
    return { result, told: told === undefined ? undefined : JSON.parse(told) as Record<string, unknown> };
  };
  const reopened = async () => heldInReplies(store, await store.listChatMessages("s1"));
  return { store, clock, turn, reopened };
}

describe("build_change wants the change itself", () => {
  it.each([
    ["Update the software-factory README.md", "Update the software-factory README.md."],
    ["Update the software-factory README.md", "update the README"],
    ["README 업데이트", "README 업데이트!"],
    ["Fix the docs", ""],
  ])("refuses %j with the body %j: no card, and the model is told to ask the owner", async (title, body) => {
    const { store, turn } = await setup();
    const { result, told } = await turn("build_change", { title, body });
    expect(told!.error).toMatch(/ask the owner/i);
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect(result.ok && result.held).toBeUndefined();
  });

  it("holds a body that says more than the title, however short", async () => {
    const { turn } = await setup();
    const { result } = await turn("build_change", { title: "Rename Save", body: "Rename the Save button to Store." });
    expect(result.ok && result.held?.[0]).toMatchObject({ summary: "Rename Save", body: "Rename the Save button to Store." });
  });
});

describe("a held write's words", () => {
  it("the card gets the body, the model gets neither it nor a button's name", async () => {
    const { turn } = await setup();
    const { result, told } = await turn("build_change", { title: TITLE, body: BODY });
    expect(result.ok && result.held).toEqual([{ id: expect.any(String), tool: "build_change", summary: TITLE, body: BODY }]);
    expect(told).toEqual({ outcome: "held", mode: "ask_all", message: HELD_FOR_CONFIRM });
    // The card's button is Build for a change and Confirm for the rest: a reply that names one is wrong on the other.
    for (const said of [HELD_FOR_CONFIRM, CHAT_SYSTEM]) expect(said).not.toMatch(/\bConfirm\b/);
  });
});

describe("a stored chat opened again", () => {
  it("has the same card under the same reply as when it was held", async () => {
    const { turn, reopened } = await setup();
    await turn(null);
    const live = [
      await turn("build_change", { title: TITLE, body: BODY }),
      await turn("add_task", { words: "call the bank tomorrow !1", body: "Ask about the card." }),
      await turn("computer_goal", { goal: "Open Notes" }),
    ].map(({ result }) => (result.ok ? result.held![0] : undefined));
    await turn(null);
    const rows = await reopened();
    expect(rows.map(({ seq: _, ...card }) => card)).toEqual(live);
    expect(rows.map((r) => r.seq)).toEqual([5, 9, 13]);
  });

  it("says how each was answered, and asks nothing again", async () => {
    const { store, turn, reopened } = await setup();
    for (const goal of ["a", "b", "c"]) await turn("computer_goal", { goal });
    const [a, b, c] = (await reopened()).map((r) => r.id) as [string, string, string];
    await store.answerHeldWrite({ id: a, from: "pending", to: "confirmed" });
    await store.answerHeldWrite({ id: b, from: "pending", to: "refused" });
    // Pressed, and the controller has not taken it yet.
    await store.appendCliCommand({ key: `chat-held:${c}`, actor: OWNER, command: "held_write_confirm", args: { held: c }, write_origin: "human_command" });
    expect((await reopened()).map((r) => r.state)).toEqual(["confirmed", "cancelled", undefined]);
  });

  it("shows no card of a message an Edit replaced, nor of another chat", async () => {
    const { store, turn, reopened } = await setup();
    await turn("computer_goal", { goal: "Old" });
    await turn("computer_goal", { goal: "New" }, { replace_last_turn: true });
    await store.startChatTurn("ct_99", "s2");
    await store.holdWrite({ key: "cg_ct_99", command: "computer run", args: ["Other"], actor: OWNER, mode: "ask_all" });
    expect((await reopened()).map((r) => r.summary)).toEqual(["New"]);
  });
});
