// The chat starts a build, not a to-do (design 04-chat-agent): "update the README to say X" makes the model call
// build_change, which makes one local work item with source `local-chat-<turn id>` (a retry adds none), held for the
// owner's Build in ask_all and ask_irreversible and run at once in full. With no stored project key it answers
// NO_PROJECT_KEY and writes nothing. No live model: a scripted one.

import { describe, expect, it } from "vitest";
import { readFeatureMap } from "../src/api/feature-map.js";
import { buildRegistry } from "../src/api/registry.js";
import { CHAT_BUILD, CHAT_DENIED, CHAT_WRITES } from "../src/core/authorize.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { HELD_FOR_CONFIRM } from "../src/core/chat-tool-call.js";
import { ChatToolBroker, featureMapTools } from "../src/core/chat-agent-tools.js";
import { NO_PROJECT_KEY } from "../src/core/task-build.js";
import { HELD_CAPABILITIES } from "../src/controller/units/commands/held-writes.js";
import { writeChatBuild } from "../src/ui/tasks-api.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { newStore } from "./helpers/store.js";

type Mode = (typeof PERMISSION_MODES)[number];
type Step = Pick<LLMResponse, "text" | "tool_calls">;
const scanner = new PatternEgressScanner(async () => []);
const broker = () => new ChatToolBroker(featureMapTools((p) => readFeatureMap(buildRegistry([]), p)));
const ASK = "update the README to say X";
const TITLE = "Update the README to say X";
const BODY = "Change the README so that it says X.";
const OWNER = "local:owner" as UserId;

/** A model that calls `tool` with `input` (one call), then answers `reply`; `seen` holds its requests. */
function scripted(tool: string, input: unknown, reply: string): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const step: Step = req.messages.at(-1)!.role === "tool" ? { text: reply } : { text: "", tool_calls: [{ id: `c_${seen.length}`, name: tool, arguments: JSON.stringify(input) }] };
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...step };
    },
  };
}
const builder = (reply: string) => scripted(CHAT_BUILD.tool, { title: TITLE, body: BODY }, reply);

async function setup(mode: Mode | null, project: string | null = "github:github.com:1", turnId = "ct_1") {
  const { store } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
  if (mode) await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
  const deps = (llm: LLMProvider): ChatDeps => ({
    store, llm, broker: broker(), scanner, clock: new FakeClock("2026-12-13T09:00:00.000Z"), newTurnId: () => turnId, project: async () => project,
  });
  return { store, deps };
}

describe("update the README to say X in the chat", () => {
  it("offers build_change and add_task, and a model that builds starts no plain to-do", async () => {
    const { store, deps } = await setup("full");
    const llm = builder("Started.");
    const r = await chatTurn(deps(llm), "s1", ASK);
    const offered = llm.seen[0]!.tools!.map((t) => t.name);
    expect(offered).toContain("build_change");
    expect(offered).toContain("add_task");
    expect(await store.listTasks(100)).toEqual([]);
    const item = await store.getWorkItemBySource("local", "local-chat-ct_1");
    expect(item).toMatchObject({ title: TITLE, project: "github:github.com:1" });
    expect(item!.problem).toContain(BODY);
    expect(r.ok && r.built).toBe(item!.id);
    if (r.ok) expect(r.reply).toContain(item!.id);
  });

  it("is held in ask_all and ask_irreversible: one card with the title and the body, no item yet", async () => {
    for (const mode of [null, "ask_all", "ask_irreversible"] as const) {
      const { store, deps } = await setup(mode);
      const llm = builder("It waits for your Build.");
      const r = await chatTurn(deps(llm), "s1", ASK);
      expect(await store.listWorkItems(10), String(mode)).toEqual([]);
      const held = await store.listHeldWrites(10);
      expect(held.map((h) => [h.key, h.command, h.args, h.write_origin, h.status])).toEqual([["local-chat-ct_1", "chat build", [TITLE, BODY], "agent", "pending"]]);
      const tool = llm.seen[1]!.messages.find((m) => m.role === "tool")!.content;
      expect(JSON.parse(tool)).toEqual({ outcome: "held", mode: held[0]!.mode, message: HELD_FOR_CONFIRM });
      expect(r).toEqual({ ok: true, cost_usd: 0, reply: "It waits for your Build.", held: [{ id: held[0]!.id, tool: "build_change", summary: TITLE, body: BODY }] });
    }
  });

  it("Build (the held write's confirm) creates the one work item, and a second confirm adds none", async () => {
    const { store, deps } = await setup("ask_all");
    await chatTurn(deps(builder("Held.")), "s1", ASK);
    const held = (await store.listHeldWrites(10))[0]!;
    const entry = HELD_CAPABILITIES["chat build"]!;
    expect(entry.capability).toBe("tasks.chat-build");
    const d = { store, commands: { actor: OWNER }, settings: { resolveProject: async () => ({ key: "github:github.com:1" }) } } as unknown as Parameters<typeof writeChatBuild>[0];
    const post = async (input: unknown) => writeChatBuild(d, input);
    expect(await entry.run(post as never, held as never)).toBeNull();
    expect(await entry.run(post as never, held as never)).toBeNull();
    const items = await store.listWorkItems(10);
    expect(items.map((i) => [i.source.id, i.title])).toEqual([["local-chat-ct_1", TITLE]]);
    expect(await store.listTasks(100)).toEqual([]);
  });

  it("the same turn sent again adds no second item", async () => {
    const { store, deps } = await setup("full");
    await chatTurn(deps(builder("Started.")), "s1", ASK);
    await chatTurn(deps(builder("Started.")), "s2", ASK);
    expect((await store.listWorkItems(10)).map((i) => i.source.id)).toEqual(["local-chat-ct_1"]);
  });

  it("with no stored project key answers NO_PROJECT_KEY and creates and holds nothing", async () => {
    for (const mode of ["ask_all", "full"] as const) {
      const { store, deps } = await setup(mode, null);
      const llm = builder("I could not start it.");
      const r = await chatTurn(deps(llm), "s1", ASK);
      expect(await store.listWorkItems(10)).toEqual([]);
      expect(await store.listHeldWrites(10)).toEqual([]);
      expect(llm.seen[1]!.messages.find((m) => m.role === "tool")!.content).toContain(NO_PROJECT_KEY);
      expect(r.ok && r.built).toBeUndefined();
      expect(r.ok && r.held).toBeUndefined();
    }
  });

  it("a reply names no build when none was started", async () => {
    const { deps } = await setup("ask_all", null);
    const r = await chatTurn(deps(builder("Nothing ran.")), "s1", ASK);
    expect(r).toEqual({ ok: true, cost_usd: 0, reply: "Nothing ran." });
  });
});

describe("the chat's build write", () => {
  it("is a chat write, and call_write never runs its capability", () => {
    expect(CHAT_WRITES).toContainEqual({ tool: "build_change", command: "chat build" });
    expect(CHAT_DENIED).toContain("tasks.chat-build");
  });

  it("the capability refuses an ID that is not a chat build's", async () => {
    const { store } = await setup(null);
    const d = { store, commands: { actor: OWNER }, settings: { resolveProject: async () => ({ key: "github:github.com:1" }) } } as unknown as Parameters<typeof writeChatBuild>[0];
    expect((await writeChatBuild(d, { id: "local-task-x", title: TITLE, body: "" })).status).toBe(400);
    expect(await store.listWorkItems(10)).toEqual([]);
  });
});

describe("a follow-up to an open build is a revision of it", () => {
  const calls: [string, unknown][] = [];
  const writes = { owner: OWNER, declared: (id: string) => (id === "items.command" ? { reversible: true } : null), call: async (id: string, input: Record<string, unknown>) => (calls.push([id, input]), { status: 200, value: {} }) };

  /** Session s1 built an item in turn ct_1; the turn is stored as answered with `ids`. */
  async function built(mode: Mode, ids: "item" | "none") {
    calls.length = 0;
    const { store, deps } = await setup("full");
    const withWrites = (llm: LLMProvider, turn: string): ChatDeps => ({ ...deps(llm), writes, newTurnId: () => turn });
    await store.startChatTurn("ct_1", "s1");
    await chatTurn(withWrites(builder("Started."), "ct_1"), "s1", ASK);
    const item = (await store.getWorkItemBySource("local", "local-chat-ct_1"))!;
    await store.finishChatTurn("ct_1", "answered", null, undefined, ids === "item" ? [item.id] : undefined);
    await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
    return { store, item, withWrites };
  }
  const revise = (reply: string) => scripted("revise_build", { feedback: "Also fix the typo", item_id: "wi_other" }, reply);

  it("holds items.command revise on the build's own item in every mode, whatever ID the model gives", async () => {
    for (const mode of PERMISSION_MODES) {
      const { store, item, withWrites } = await built(mode, "item");
      const llm = revise("It waits for your click.");
      const r = await chatTurn(withWrites(llm, "ct_2"), "s1", "also fix the typo");
      expect(llm.seen[0]!.tools!.map((t) => t.name), mode).toContain("revise_build");
      const pending = (await store.listHeldWrites(10)).filter((h) => h.status === "pending");
      expect(pending.map((h) => h.args), mode).toEqual([["items.command", JSON.stringify({ id: item.id, command: "revise", note: "Also fix the typo" })]]);
      expect(calls, mode).toEqual([]);
      expect(r.ok && r.reply, mode).toContain(`Revision of ${item.id} is waiting for your click.`);
      expect(r.ok && r.reply, mode).not.toMatch(/under way/);
    }
  });

  it("offers no revise_build and holds nothing when the session has no open build", async () => {
    const { store, withWrites } = await built("ask_all", "none");
    const before = (await store.listHeldWrites(10)).length;
    const llm = scripted("revise_build", { feedback: "x" }, "No.");
    await chatTurn(withWrites(llm, "ct_2"), "s1", "also fix the typo");
    expect(llm.seen[0]!.tools!.map((t) => t.name)).not.toContain("revise_build");
    expect((await store.listHeldWrites(10)).length).toBe(before);
    const fresh = await setup("ask_all");
    const other = revise("No.");
    await chatTurn({ ...fresh.deps(other), writes }, "s9", "hello");
    expect(other.seen[0]!.tools!.map((t) => t.name)).not.toContain("revise_build");
  });
});
