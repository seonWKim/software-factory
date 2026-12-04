// The chat answers a suggestion (design 04-chat-agent, 08-suggestions, 08-permissions): suggestion_answer, the
// chat's third write, accepts or dismisses a suggestion by id with an optional reason. It passes authorizeWrite as
// the write `suggestions answer` (chat tool suggestion_answer, origin agent, the owner's user ID as actor, key
// sa_<turn id>_<n>); held in ask_all and ask_irreversible and confirmed with `confirm <id>` through HELD_CAPABILITIES,
// run in full through the registry's callWrite of suggestions.answer as the owner. Driven through chat.send with a
// scripted model and a SQLite store in memory; no live model call.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { HELD_CAPABILITIES } from "../src/controller/units/commands/held-writes.js";
import { AGENT_WRITE_IN_CHAT, CHAT_SUGGESTION_ANSWER, CHAT_WRITES, OwnerAuth, permissionGate } from "../src/core/authorize.js";
import { CHAT_SYSTEM } from "../src/core/chat-agent.js";
import { type SuggestionAnswerInput, suggestionAnswerTool } from "../src/core/chat-agent-tools.js";
import { type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import type { UserId } from "../src/core/types.js";
import { PERMISSION_MODES } from "../src/controller/settings/permission-mode.setting.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore, NewSuggestion } from "../src/interfaces/factory-store.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/interfaces/llm-provider.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

type Mode = (typeof PERMISSION_MODES)[number];
type Step = Pick<LLMResponse, "text" | "tool_calls">;
const OWNER = "local:owner@example.com" as UserId;
const sample = (n: number): NewSuggestion => ({ kind: "automate", title: `Suggestion ${n}`, body: `pattern ${n}`, evidence: `ev_${n}`, proposed_action: `do ${n}` });

/**
 * A model that calls suggestion_answer once with `args`, then replies with the tool's message (or its error), as a
 * model saying the result does.
 */
function answerer(args: Record<string, unknown>): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const last = req.messages.at(-1)!;
      let step: Step;
      if (last.role === "tool") {
        const v = JSON.parse(last.content) as { message?: string; error?: string };
        step = { text: v.error ?? v.message ?? "" };
      } else step = { text: "", tool_calls: [{ id: `c_${seen.length}`, name: "suggestion_answer", arguments: JSON.stringify(args) }] };
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...step };
    },
  };
}

/** The store with two new suggestions, the owner, and `mode` (null: the default); `send` posts chat.send as the owner with `llm`. */
async function setup(mode: Mode | null) {
  const clock = new FakeClock("2026-12-04T10:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  if (mode) await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
  const a = await store.insertSuggestion(sample(1));
  clock.advance(1000);
  const b = await store.insertSuggestion(sample(2));
  const deps = (llm: LLMProvider | null, actor: UserId | null = OWNER) =>
    ({ store, scanner: cleanScanner, clock, commands: { actor, source: "environment", token: "" }, settings: { ask: { llm, log: silent } } }) as unknown as ServerDeps;
  const send = async (llm: LLMProvider, text: string, actor: UserId | null = OWNER) => {
    const r = await registryWrite(REGISTRY, deps(llm, actor), "/api/v1/chat/send", { text }, new Withholder(cleanScanner));
    return r.value as { turn_id: string; session_id: string; outcome: string; reply?: string };
  };
  const stored = async (id: string) => (await store.listSuggestions(100)).find((s) => s.id === id)!;
  return { store, clock, a, b, send, stored };
}

describe("suggestion_answer, the chat's suggestion answer", () => {
  it("is offered with id, answer (accept or dismiss) and an optional reason when chat.send binds the answer call, and not without an acting owner", async () => {
    const h = await setup("full");
    const llm = answerer({ id: h.a.id, answer: "accept" });
    await h.send(llm, "accept it");
    const offered = llm.seen[0]!.tools!.find((t) => t.name === "suggestion_answer");
    expect(offered?.parameters).toMatchObject({
      type: "object",
      properties: { id: { type: "string" }, answer: { type: "string", enum: ["accept", "dismiss"] }, reason: { type: "string" } },
      required: ["id", "answer"],
    });
    expect((offered?.parameters as { required: string[] }).required).not.toContain("reason");
    const none = answerer({ id: h.a.id, answer: "accept" });
    await h.send(none, "accept it", null);
    expect(none.seen[0]!.tools!.map((t) => t.name)).not.toContain("suggestion_answer");
  });

  it("goes through the gate as `suggestions answer` with chat tool suggestion_answer, origin agent, the owner as actor, keyed sa_<turn id>_<n>", async () => {
    const { store, a, b } = await setup("full");
    const posted: SuggestionAnswerInput[] = [];
    const tool = suggestionAnswerTool({ store, scanner: cleanScanner }, { owner: OWNER, answer: async (input) => {
      posted.push(input);
      return { status: 200, value: { answered: true, suggestion: { id: input.id, state: "accepted" } } };
    } }, "ct_7");
    await tool.call({ id: a.id, answer: "accept" });
    await tool.call({ id: b.id, answer: "dismiss", reason: "not now" });
    const rows = (await store.listCliCommandsAfter(0, 100)).filter((c) => c.command === "suggestions answer");
    expect(rows.map((c) => [c.key, c.actor, c.write_origin, c.permission_mode])).toEqual([["sa_ct_7_1", OWNER, "agent", "full"], ["sa_ct_7_2", OWNER, "agent", "full"]]);
    expect(posted).toEqual([{ id: a.id, answer: "accept" }, { id: b.id, answer: "dismiss", reason: "not now" }]);
    expect(CHAT_SUGGESTION_ANSWER).toEqual({ tool: "suggestion_answer", command: "suggestions answer" });
    expect(permissionGate({ mode: "full", reversible: undefined, origin: "agent", in_chat_turn: true, command: "suggestions answer", chat_tool: "suggestion_answer" })).toEqual({ outcome: "run" });
    expect(permissionGate({ mode: "full", reversible: undefined, origin: "agent", in_chat_turn: true, command: "suggestions answer" })).toEqual({ outcome: "refuse", reason: AGENT_WRITE_IN_CHAT });
  });

  it("CHAT_WRITES lists the suggestion_answer pair with the chat's other writes", () => {
    expect(CHAT_WRITES).toContainEqual({ tool: "suggestion_answer", command: "suggestions answer" });
    expect(CHAT_WRITES).toContainEqual({ tool: "add_task", command: "task add" });
    expect(CHAT_WRITES).toContainEqual({ tool: "plugins_import", command: "plugins import" });
  });

  it("in full, a chat accept and a chat dismiss change new suggestions through suggestions.answer, with the owner's user ID and the reason", async () => {
    const h = await setup("full");
    const accepted = await h.send(answerer({ id: h.a.id, answer: "accept", reason: "worth it" }), "accept the first one, worth it");
    expect(accepted).toMatchObject({ outcome: "answered", reply: `Suggestion ${h.a.id} is now accepted.` });
    expect(await h.stored(h.a.id)).toMatchObject({ state: "accepted", answered_by: OWNER, answer_reason: "worth it" });
    const dismissed = await h.send(answerer({ id: h.b.id, answer: "dismiss", reason: "not useful" }), "dismiss the second, not useful");
    expect(dismissed).toMatchObject({ outcome: "answered", reply: `Suggestion ${h.b.id} is now dismissed.` });
    expect(await h.stored(h.b.id)).toMatchObject({ state: "dismissed", answered_by: OWNER, answer_reason: "not useful" });
    // Only suggestions.answer wrote them: the run write rows are the gate's, one per answer.
    expect((await h.store.listCliCommandsAfter(0, 100)).filter((c) => c.command === "suggestions answer").map((c) => c.args)).toHaveLength(2);
  });

  it("a second chat answer to an answered suggestion changes nothing, and the reply says it was already answered", async () => {
    const h = await setup("full");
    await h.send(answerer({ id: h.a.id, answer: "accept", reason: "worth it" }), "accept it");
    const first = await h.stored(h.a.id);
    h.clock.advance(60_000);
    const again = await h.send(answerer({ id: h.a.id, answer: "dismiss", reason: "changed my mind" }), "dismiss it");
    expect(again.outcome).toBe("answered");
    expect(again.reply).toMatch(/already answered/);
    expect(await h.stored(h.a.id)).toEqual(first);
  });

  it("in full, an unknown suggestion id answers the capability's refusal as the tool's error", async () => {
    const h = await setup("full");
    const llm = answerer({ id: "sg_none", answer: "accept" });
    const r = await h.send(llm, "accept sg_none");
    const tool = llm.seen[1]!.messages.at(-1)!;
    expect(JSON.parse(tool.content)).toEqual({ error: "No such suggestion." });
    expect(r.reply).toBe("No such suggestion.");
    expect((await h.store.listSuggestions(100)).every((s) => s.state === "new")).toBe(true);
  });
});

/** `confirm <id>` as `user` through the local CLI, then the controller's command step. */
async function confirmer(store: FactoryStore, clock: FakeClock) {
  const controller = new ControllerRole({ store, source: new FakeSource(), auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
  let n = 0;
  const cli = (user: UserId): LocalCliDeps => ({ answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "", newId: () => `k${++n}` });
  return async (id: string) => {
    await runLocalCli(cli(OWNER), { action: "confirm_held", held: id });
    await controller.tickCommands();
  };
}

describe("a held suggestion_answer", () => {
  it("HELD_CAPABILITIES maps `suggestions answer` to suggestions.answer, a declared owner POST", () => {
    expect(HELD_CAPABILITIES["suggestions answer"]?.capability).toBe("suggestions.answer");
    expect(REGISTRY.capabilities.find((c) => c.id === "suggestions.answer")).toMatchObject({ method: "POST", permission: "owner" });
  });

  it.each([["ask_all"], ["ask_irreversible"], [null]] as const)("in %s, is held once and changes nothing; confirm <id> answers it through suggestions.answer", async (mode) => {
    const h = await setup(mode);
    const r = await h.send(answerer({ id: h.a.id, answer: "dismiss", reason: "not now" }), "dismiss it");
    expect(r.reply).toMatch(/confirm hw_/);
    expect(await h.stored(h.a.id)).toMatchObject({ state: "new", answered_by: null });
    const held = (await h.store.listHeldWrites(100)).filter((w) => w.command === "suggestions answer");
    expect(held.map((w) => [w.key, w.args, w.actor, w.write_origin, w.mode, w.status])).toEqual([[`sa_${r.turn_id}_1`, [h.a.id, "dismiss", "not now"], OWNER, "agent", mode ?? "ask_irreversible", "pending"]]);
    await (await confirmer(h.store, h.clock))(held[0]!.id);
    expect(await h.stored(h.a.id)).toMatchObject({ state: "dismissed", answered_by: OWNER, answer_reason: "not now" });
    expect((await h.store.getHeldWrite(held[0]!.id))?.status).toBe("confirmed");
  });
});

describe("the chat's system prompt", () => {
  it("tells the model to call suggestion_answer when the owner asks to accept or dismiss a suggestion", () => {
    expect(CHAT_SYSTEM).toMatch(/When the owner asks to accept or dismiss a suggestion, call suggestion_answer/);
  });
});
