// The chat's tools (design 04-chat-agent): the four feature-map read tools over the feature map
// (src/api/feature-map.ts) of a fixture registry, and the chat's broker, which serves read-only tools only.

import { describe, expect, it } from "vitest";
import { readFeatureMap } from "../src/api/feature-map.js";
import { buildRegistry, callCapability, declare, refuse } from "../src/api/registry.js";
import { array, integer, jsonObject, object, optional, string } from "../src/api/schema.js";
import {
  type ChatTool, ChatToolBroker, type FeatureCaller, type PluginImport, type PluginItem, type PluginResult,
  type PluginSelectionInput, type WriteCaller, callFeatureTool, callWriteTool, chatCallContext, chatToolsOf, featureMapTools, pluginsImportTool,
} from "../src/core/chat-agent-tools.js";
import { computerGoalTool } from "../src/core/chat-computer-goal.js";
import { CALL_FEATURE_MAX_CHARS, CALL_FEATURE_ROWS } from "../src/core/trim-result.js";
import { AGENT_WRITE_IN_CHAT, CHAT_DENIED, CHAT_WRITE_DENIED, CHAT_WRITES, permissionGate } from "../src/core/authorize.js";
import type { UserId } from "../src/shared/types.js";
import { localWithOffset, whenText } from "../src/shared/plain-words.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import { newStore } from "./helpers/store.js";
import { type ChatDeps, chatTools, chatTurn } from "../src/core/chat-agent.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";

const PING = declare({
  id: "store.ping", area: "store", description: "Answers that the store is up.", permission: "read", method: "GET", path: "/api/v1/store/ping",
  input: object({ times: integer() }), output: object({ up: string() }), run: () => ({ up: "yes" }),
});
const ADD = declare({
  id: "tasks.add", area: "tasks", description: "Adds a task.", permission: "owner", method: "POST", path: "/api/v1/tasks/add",
  input: object({ title: string() }), output: object({ id: string() }), run: () => ({ id: "t1" }),
});
const REGISTRY = buildRegistry([PING, ADD]);
const read = (path: string) => readFeatureMap(REGISTRY, path);
const broker = () => new ChatToolBroker(featureMapTools(read));
const CTX = chatCallContext("s1");
const now = () => new Date("2026-11-28T09:00:00.000Z");
const read_at = localWithOffset("2026-11-28T09:00:00.000Z");
const byName = (name: string) => featureMapTools(read).find((t) => t.name === name)!;

describe("the feature-map read tools", () => {
  it("are the chat's tools today, all read-only, in this order", () => {
    const tools = chatTools(broker());
    expect(tools.map((t) => t.name)).toEqual(["list_areas", "list_features", "get_feature", "get_feature_schema"]);
    expect(tools.every((t) => t.read_only)).toBe(true);
    for (const t of tools) expect(t.input_schema).toMatchObject({ type: "object" });
  });

  it("list_areas gives every area with its feature ids", async () => {
    expect(await broker().call(CTX, "list_areas", {})).toEqual({ ok: true, content: { areas: [
      { id: "store", capabilities: ["store.ping"], undeclared: expect.any(Number) },
      { id: "tasks", capabilities: ["tasks.add"], undeclared: expect.any(Number) },
    ] } });
  });

  it("list_features gives one area's features, and none for an area with none", async () => {
    const r = await broker().call(CTX, "list_features", { area: "tasks" });
    expect(r).toEqual({ ok: true, content: { area: "tasks", features: [{ id: "tasks.add", area: "tasks", description: "Adds a task.", permission: "owner", method: "POST", path: "/api/v1/tasks/add" }] } });
    expect(await broker().call(CTX, "list_features", { area: "nowhere" })).toEqual({ ok: true, content: { area: "nowhere", features: [] } });
    expect(await broker().call(CTX, "list_features", {})).toMatchObject({ ok: false, error_code: "bad_args" });
  });

  it("get_feature gives one feature's summary; an unknown id is not found", async () => {
    expect(await byName("get_feature").call({ id: "store.ping" })).toEqual({
      ok: true, content: { feature: { id: "store.ping", area: "store", description: "Answers that the store is up.", permission: "read", method: "GET", path: "/api/v1/store/ping" } },
    });
    expect(await byName("get_feature").call({ id: "store.nope" })).toMatchObject({ ok: false, error_code: "not_found" });
    expect(await byName("get_feature").call({ id: 3 })).toMatchObject({ ok: false, error_code: "bad_args" });
  });

  it("get_feature_schema gives the input and output JSON Schemas of the declaration", async () => {
    const r = await byName("get_feature_schema").call({ id: "tasks.add" });
    expect(r).toEqual({ ok: true, content: { id: "tasks.add", input: ADD.input.json(), output: ADD.output.json() } });
    expect(await byName("get_feature_schema").call({ id: "no/such" })).toMatchObject({ ok: false, error_code: "not_found" });
  });
});

describe("the chat's broker", () => {
  const extra: ChatTool = { name: "store.count", read_only: true, description: "Counts.", input_schema: { type: "object" }, call: async () => ({ ok: true, content: 3 }) };

  it("refuses a tool that is not read-only, and a name given twice", () => {
    const write = { ...extra, read_only: false } as unknown as ChatTool;
    expect(() => new ChatToolBroker([write])).toThrow(/only read-only/);
    expect(() => new ChatToolBroker([extra, extra])).toThrow(/twice/);
  });

  it("lists the granted tools, answers unknown_tool for a name it does not serve, and hides a thrown error's text", async () => {
    const throws: ChatTool = { ...extra, name: "store.boom", call: async () => { throw new Error("secret detail"); } };
    const b = new ChatToolBroker([...featureMapTools(read), extra, throws]);
    expect(b.listTools(["store.count"]).map((t) => t.name)).toEqual(["store.count"]);
    expect(b.allTools().map((t) => t.name)).toContain("store.count");
    expect(b.allTools()[0]).not.toHaveProperty("call");
    expect(await b.call(CTX, "git.store_branch", {})).toMatchObject({ ok: false, error_code: "unknown_tool" });
    expect(await b.call(CTX, "store.boom", {})).toEqual({ ok: false, error_code: "tool_error", message: "store.boom failed" });
  });
});

describe("call_feature", () => {
  // A fixture registry: a GET list that records its runs, a GET that refuses, and a POST that must never run.
  const runs: string[] = [];
  const ITEMS = declare({
    id: "items.list", area: "items", description: "Lists items.", permission: "read", method: "GET", path: "/api/v1/items",
    input: object({ blocked_on: optional(string()) }), output: object({ total: integer(), items: array(jsonObject()), as_of: string() }),
    run: (_c, i) => {
      runs.push(`items.list:${i.blocked_on ?? ""}`);
      const items = Array.from({ length: 57 }, (_, n) => ({ id: `wi_${n}`, title: `Item ${n}`, blocked_on: "human" }));
      return { total: items.length, items, as_of: "2026-11-28T00:00:00.000Z" };
    },
  });
  const SHUT = declare({
    id: "store.shut", area: "store", description: "Refuses.", permission: "owner", method: "GET", path: "/api/v1/store/shut",
    input: object({}), output: object({ up: string() }), run: () => (runs.push("store.shut"), refuse(503, "The store is shut.")),
  });
  const WRITE = declare({
    id: "tasks.add", area: "tasks", description: "Adds a task.", permission: "owner", method: "POST", path: "/api/v1/tasks/add",
    input: object({ title: string() }), output: object({ id: string() }), run: () => (runs.push("tasks.add"), { id: "t1" }),
  });
  const BIG = declare({
    id: "store.big", area: "store", description: "One huge text.", permission: "read", method: "GET", path: "/api/v1/store/big",
    input: object({}), output: object({ text: string() }), run: () => ({ text: "x".repeat(CALL_FEATURE_MAX_CHARS + 1) }),
  });
  const LIVE = buildRegistry([ITEMS, SHUT, WRITE, BIG]);
  const scanner = new PatternEgressScanner(async () => []);
  const d = { clock: new FakeClock("2026-11-28T00:00:00.000Z") } as unknown as ServerDeps;
  const caller: FeatureCaller = (id, input) => callCapability(LIVE, d, id, input, new Withholder(scanner));
  const tool = () => callFeatureTool(caller, now);
  const fresh = () => runs.splice(0);

  it("is offered with the four feature-map tools, read-only, with input id (string) and input (object)", () => {
    const tools = chatTools(new ChatToolBroker(chatToolsOf(read, caller, now)));
    expect(tools.map((t) => t.name)).toEqual(["list_areas", "list_features", "get_feature", "get_feature_schema", "call_feature"]);
    const t = tools.find((x) => x.name === "call_feature")!;
    expect(t.read_only).toBe(true);
    expect(t.input_schema).toMatchObject({ type: "object", properties: { id: { type: "string" }, input: { type: "object" } }, required: ["id"] });
  });

  it("runs a GET capability with its input and answers its data", async () => {
    fresh();
    const r = await tool().call({ id: "items.list", input: { blocked_on: "human" } });
    expect(r.ok).toBe(true);
    expect(fresh()).toEqual(["items.list:human"]);
    expect(r.ok && r.content).toMatchObject({ id: "items.list", result: { total: 57, as_of: whenText("2026-11-28T00:00:00.000Z", now()) } });
  });

  it("refuses a POST capability and an unknown id, and never runs either", async () => {
    fresh();
    expect(await tool().call({ id: "tasks.add", input: { title: "x" } })).toMatchObject({ ok: false, error_code: "not_get" });
    expect(await tool().call({ id: "tasks.nope", input: {} })).toMatchObject({ ok: false, error_code: "not_found", message: "No feature tasks.nope." });
    expect(fresh()).toEqual([]);
  });

  it("checks input against the capability's own schema, and a bad input runs nothing", async () => {
    fresh();
    const r = await tool().call({ id: "items.list", input: { blocked_on: 7 } });
    expect(r).toMatchObject({ ok: false, error_code: "bad_input" });
    expect(r.ok ? "" : r.message).toMatch(/blocked_on/);
    expect(await tool().call({ id: "items.list", input: "human" })).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(await tool().call({ input: {} })).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(fresh()).toEqual([]);
  });

  it("answers a capability's refusal as ok false with its error text", async () => {
    fresh();
    expect(await tool().call({ id: "store.shut" })).toEqual({ ok: false, error_code: "refused", message: "The store is shut." });
    expect(fresh()).toEqual(["store.shut"]);
  });

  it("keeps the first rows of each top-level list and names each cut field with its shown and total counts", async () => {
    const r = await tool().call({ id: "items.list", input: {} });
    const content = (r.ok ? r.content : null) as { result: { items: { id: string }[]; total: number }; trimmed: unknown };
    expect(content.result.items.map((i) => i.id)).toEqual(Array.from({ length: CALL_FEATURE_ROWS }, (_, n) => `wi_${n}`));
    expect(content.trimmed).toEqual([{ field: "items", shown: CALL_FEATURE_ROWS, total: 57 }]);
    // A list within the cap is whole, and no trimmed is answered.
    const short = await callFeatureTool(async () => ({ status: 200, value: { items: [{ id: "a" }] } }), now).call({ id: "items.list" });
    expect(short).toEqual({ ok: true, content: { id: "items.list", read_at, result: { items: [{ id: "a" }] } } });
  });

  const answering = (value: unknown) => callFeatureTool(async () => ({ status: 200, value }), now);
  type Content = { result: Record<string, unknown[]>; trimmed: { field: string; shown: number; total: number }[] };
  const contentOf = async (value: unknown, args: object = {}) => {
    const r = await answering(value).call({ id: "items.list", ...args });
    return (r.ok ? r.content : r) as Content;
  };

  it("with fields, each list row keeps only those keys, and the rest of the answer stays", async () => {
    const items = Array.from({ length: 30 }, (_, n) => ({ id: `wi_${n}`, title: `T${n}`, why: "x".repeat(2_000) }));
    const c = await contentOf({ total: 30, items }, { fields: ["id", "title"] });
    expect(c.result.total).toBe(30);
    expect(c.result.items).toEqual(items.slice(0, CALL_FEATURE_ROWS).map(({ id, title }) => ({ id, title })));
    expect(await answering({ items }).call({ id: "items.list", fields: "id" })).toMatchObject({ ok: false, error_code: "bad_args" });
  });

  it("an answer over the cap cuts its largest lists to fewer rows until it fits, and names each cut", async () => {
    const big = Array.from({ length: 30 }, (_, n) => ({ id: n, text: "x".repeat(1_500) }));
    const c = await contentOf({ items: big, alerts: [{ id: "a" }], nested: { rows: big } });
    expect(JSON.stringify(c).length).toBeLessThanOrEqual(CALL_FEATURE_MAX_CHARS);
    expect(c.result.alerts).toEqual([{ id: "a" }]);
    const nested = (c.result.nested as unknown as { rows: unknown[] }).rows;
    expect(c.trimmed).toEqual([{ field: "items", shown: c.result.items!.length, total: 30 }, { field: "nested.rows", shown: nested.length, total: 30 }]);
    expect(c.result.items!.length + nested.length).toBeGreaterThan(5);
  });

  it("answers too_large only for a result over the cap with no list to cut, never a part of it", async () => {
    const r = await tool().call({ id: "store.big" });
    expect(r).toMatchObject({ ok: false, error_code: "too_large" });
    expect(r.ok ? "" : r.message).toMatch(/^too_large/);
    expect(JSON.stringify(r)).not.toContain("xxxxxxxxxx");
  });

  it("the system prompt answers status, needs-me, waiting-to-merge, merged and load questions from the digest at once when it is attached, and reads it first only when it is not", () => {
    const at = CHAT_SYSTEM.indexOf("overview.brief");
    for (const words of ["how it is going", "what needs the owner", "what waits to merge", "what merged today", "passed review", "whether main is green", "this computer's load", "what comes next"]) expect(CHAT_SYSTEM.slice(0, at)).toContain(words);
    expect(CHAT_SYSTEM).toMatch(/already follows the owner's message[^.]*answer at once and call no tool\. Else call it first\./);
    expect(at).toBeLessThan(CHAT_SYSTEM.indexOf("items.list"));
  });

  it("the system prompt sends live-data questions to call_feature and asks it to say when a list was trimmed", () => {
    expect(CHAT_SYSTEM).toContain("call_feature");
    expect(CHAT_SYSTEM).toMatch(/items\.list[^.]*blocked_on[^.]*human/);
    expect(CHAT_SYSTEM).toMatch(/activity\.actors[^.]*alerts[^.]*running/);
    expect(CHAT_SYSTEM).toMatch(/trimmed/);
  });

  describe("in a chat turn", () => {
    const SECRET = `ghp_${"Ab3".repeat(12)}`;
    function scripted(steps: Partial<LLMResponse>[]): LLMProvider & { seen: LLMRequest[] } {
      const seen: LLMRequest[] = [];
      return { seen, async complete(req) { seen.push(req); return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...(steps[seen.length - 1] ?? { text: "end" }) }; } };
    }
    const memory = (): ChatDeps["store"] => ({ listChatMessages: async () => [], appendChatMessages: async () => true, recordChatSpend: async () => true });
    const turn = (llm: LLMProvider, c: FeatureCaller) =>
      chatTurn({ store: memory(), llm, broker: new ChatToolBroker(chatToolsOf(read, c, now)), scanner, clock: new FakeClock(), newTurnId: () => "ct_1" }, "s1", "What needs me today?");
    const ask = { tool_calls: [{ id: "c1", name: "call_feature", arguments: JSON.stringify({ id: "items.list", input: { blocked_on: "human" } }) }] };

    it("a secret-like value in a result withholds the turn, and is in no message the provider receives", async () => {
      const llm = scripted([ask, { text: "never" }]);
      const leaky: FeatureCaller = async () => ({ status: 200, value: { items: [{ id: "wi_1", title: `token ${SECRET}` }] } });
      expect(await turn(llm, leaky)).toEqual({ ok: false, reason: "withheld" });
      expect(llm.seen).toHaveLength(1);
      expect(JSON.stringify(llm.seen)).not.toContain(SECRET);
    });

    it("through the registry, a secret in a capability's answer never reaches the provider", async () => {
      const LEAK = declare({
        id: "items.list", area: "items", description: "Leaks.", permission: "read", method: "GET", path: "/api/v1/items",
        input: object({}), output: object({ items: array(object({ id: string(), title: string() })) }), run: () => ({ items: [{ id: "wi_1", title: `token ${SECRET}` }] }),
      });
      const llm = scripted([ask, { text: "Done." }]);
      const viaRegistry: FeatureCaller = (id, input) => callCapability(buildRegistry([LEAK]), d, id, input, new Withholder(scanner));
      await turn(llm, (id) => viaRegistry(id, {}));
      expect(JSON.stringify(llm.seen)).not.toContain(SECRET);
    });
  });
});

// plugins_import (design 04-chat-agent, 08-permissions): the chat's second write, the CLI's selection through an
// injected PluginImport (a fake here), gated as the table's `plugins import`. A real store; no live model.
describe("plugins_import, the chat's plugin import", () => {
  const scanner = new PatternEgressScanner(async () => []);
  const FOUND = [
    { kind: "skill", source: "claude", name: "deploy", line: "found skill deploy from claude" },
    { kind: "mcp_server", source: "codex", name: "docs", line: "found mcp_server docs from codex" },
  ];
  const OUTCOMES = ["stored", "updated", "already_added", "refused", "not_found"] as const;
  function fakeImport() {
    const finds: PluginSelectionInput[] = [];
    const stores: PluginItem[][] = [];
    const plugins: PluginImport = {
      async find(sel) {
        finds.push(sel);
        return { found: FOUND, missing: [], errors: [] };
      },
      async store(items) {
        stores.push([...items]);
        return { results: items.map((i, n): PluginResult => ({ ...i, outcome: OUTCOMES[n % OUTCOMES.length]!, line: `${OUTCOMES[n % OUTCOMES.length]} ${i.name}` })), errors: [] };
      },
    };
    return { plugins, finds, stores };
  }
  async function setup(mode: (typeof PERMISSION_MODES)[number]) {
    const { store } = await newStore(new FakeClock("2026-11-30T09:00:00.000Z"));
    await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: "local:owner" });
    const f = fakeImport();
    return { store, ...f, tool: pluginsImportTool({ store, scanner }, f.plugins, "ct_1") };
  }

  it("is offered to a chat turn with the CLI's selection as its inputs: items, sources, kinds, from and dry_run", async () => {
    const { store, plugins } = await setup("full");
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = { async complete(req) { seen.push(req); return { text: "ok", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } }; } };
    await chatTurn({ store, llm, broker: broker(), scanner, clock: new FakeClock(), newTurnId: () => "ct_1", plugins }, "s1", "import my skills");
    const offered = seen[0]!.tools!.find((t) => t.name === "plugins_import");
    expect(Object.keys((offered!.parameters as { properties: object }).properties)).toEqual(["items", "sources", "kinds", "from", "dry_run"]);
  });

  it.each(["ask_all", "ask_irreversible"] as const)("%s holds it: nothing stored, one held `plugins import` row, answered with confirm <id>", async (mode) => {
    const { store, stores, tool } = await setup(mode);
    const r = await tool.call({ sources: ["claude"], kinds: ["skill"] });
    expect(stores).toEqual([]);
    const held = await store.listHeldWrites(10);
    expect(held.map((h) => [h.command, h.args, h.write_origin, h.mode, h.status])).toEqual([["plugins import", ["--source", "claude", "--kind", "skill"], "agent", mode, "pending"]]);
    expect(r).toMatchObject({ ok: true, content: { outcome: "held", held_write: held[0]!.id, mode } });
    expect((r as { content: { message: string } }).content.message).toContain(`confirm ${held[0]!.id}`);
    expect((r as { content: { summary: string } }).content.summary).toBe("2 items: deploy, docs");
    expect(await store.listCliCommandsAfter(0, 100)).toEqual([]);
  });

  it("full runs it: each found item is stored through the import and each result is answered", async () => {
    const { store, stores, tool } = await setup("full");
    const r = await tool.call({ items: [{ kind: "skill", source: "claude", name: "deploy" }] });
    expect(stores).toEqual([FOUND.map(({ kind, source, name }) => ({ kind, source, name }))]);
    expect(r).toMatchObject({ ok: true, content: { outcome: "imported", mode: "full", results: [{ name: "deploy", outcome: "stored" }, { name: "docs", outcome: "updated" }] } });
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect((await store.listCliCommandsAfter(0, 100)).map((c) => [c.command, c.write_origin, c.permission_mode])).toEqual([["plugins import", "agent", "full"]]);
  });

  it("answers every outcome the import gives: stored, updated, already_added, refused and not_found", async () => {
    const { store } = await setup("full");
    const many = Array.from({ length: 5 }, (_, n) => ({ kind: "skill", source: "claude", name: `s${n}`, line: `found s${n}` }));
    const f = fakeImport();
    const tool = pluginsImportTool({ store, scanner }, { ...f.plugins, find: async () => ({ found: many, missing: [], errors: [] }) }, "ct_1");
    const r = await tool.call({});
    expect((r as { content: { results: PluginResult[] } }).content.results.map((x) => x.outcome)).toEqual([...OUTCOMES]);
  });

  it("dry_run true answers the found items and stores nothing, in every mode", async () => {
    for (const mode of PERMISSION_MODES) {
      const { store, stores, tool } = await setup(mode);
      const r = await tool.call({ dry_run: true, from: "/tmp/plugin" });
      expect(r).toMatchObject({ ok: true, content: { outcome: "dry_run", found: FOUND, message: "dry run: 2 found, nothing stored" } });
      expect(stores).toEqual([]);
      expect(await store.listHeldWrites(10)).toEqual([]);
      expect(await store.listCliCommandsAfter(0, 100)).toEqual([]);
    }
  });

  it("refuses a malformed selection before it scans", async () => {
    const { finds, tool } = await setup("full");
    for (const args of [{ sources: "claude" }, { items: [{ kind: "skill" }] }, { dry_run: "yes" }, { from: "" }]) expect(await tool.call(args)).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(finds).toEqual([]);
  });

  it("passes the gate only as the plugins_import tool; task_done and merge stay refused from a chat turn in every mode", async () => {
    for (const mode of PERMISSION_MODES) {
      expect(permissionGate({ mode, reversible: false, origin: "agent", in_chat_turn: true, command: "plugins import", chat_tool: "plugins_import" }).outcome).toBe(mode === "full" ? "run" : "hold");
      expect(permissionGate({ mode, reversible: false, origin: "agent", in_chat_turn: true, command: "plugins import" })).toEqual({ outcome: "refuse", reason: AGENT_WRITE_IN_CHAT });
      for (const command of ["task done", "merge"]) {
        expect(permissionGate({ mode, reversible: false, origin: "agent", in_chat_turn: true, command, chat_tool: "plugins_import" })).toEqual({ outcome: "refuse", reason: AGENT_WRITE_IN_CHAT });
      }
    }
    for (const name of ["task_done", "merge", "plugins_import"]) expect(await broker().call(CTX, name, {})).toMatchObject({ ok: false, error_code: AGENT_WRITE_IN_CHAT });
  });
});

describe("computer_goal, the chat's goal run (design 05-computer-use)", () => {
  const scanner = new PatternEgressScanner(async () => []);
  async function setup(mode: (typeof PERMISSION_MODES)[number]) {
    const { store } = await newStore(new FakeClock("2026-12-05T09:00:00.000Z"));
    await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: "local:owner" });
    return { store, tool: computerGoalTool({ store, scanner }, "ct_1") };
  }

  it.each(PERMISSION_MODES)("%s holds the goal with its caps as one pending `computer run`, and runs nothing", async (mode) => {
    const { store, tool } = await setup(mode);
    const r = await tool.call({ goal: "open Notes", steps: 5 });
    expect(r).toMatchObject({ ok: true, content: { outcome: "held", goal: "open Notes", steps: 5, minutes: 10 } });
    const held = await store.listHeldWrites(100);
    expect(held.map((h) => [h.command, h.args, h.status])).toEqual([["computer run", ["open Notes", "--steps", "5", "--minutes", "10"], "pending"]]);
    expect((r as { content: { held_write: string } }).content.held_write).toBe(held[0]!.id);
  });

  it("holds one goal per turn: a second call stores nothing and says the goal is already held", async () => {
    const { store, tool } = await setup("full");
    await tool.call({ goal: "open Notes" });
    expect(await tool.call({ goal: "open Mail" })).toMatchObject({ ok: true, content: { outcome: "already_held" } });
    expect((await store.listHeldWrites(100)).map((h) => h.args[0])).toEqual(["open Notes"]);
  });

  it("has no confirm input: a confirm the model passes is ignored, and the held write stays pending", async () => {
    const { store, tool } = await setup("full");
    expect(Object.keys((tool.descriptor.input_schema as { properties: object }).properties)).toEqual(["goal", "steps", "minutes"]);
    expect(await tool.call({ goal: "open Notes", confirm: true })).toMatchObject({ ok: true, content: { outcome: "held" } });
    expect((await store.listHeldWrites(100)).map((h) => h.status)).toEqual(["pending"]);
  });

  it("refuses a missing goal or a bad cap before it stores anything", async () => {
    const { store, tool } = await setup("full");
    for (const args of [{}, { goal: "" }, { goal: "x", steps: 0 }, { goal: "x", minutes: 1.5 }]) expect(await tool.call(args)).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(await store.listHeldWrites(100)).toEqual([]);
  });

  it("passes the gate only as the computer_goal tool, held in every mode, full too", () => {
    for (const mode of PERMISSION_MODES) {
      expect(permissionGate({ mode, reversible: true, origin: "agent", in_chat_turn: true, command: "computer run", chat_tool: "computer_goal" })).toEqual({ outcome: "hold" });
      expect(permissionGate({ mode, reversible: true, origin: "agent", in_chat_turn: true, command: "computer run" })).toEqual({ outcome: "refuse", reason: AGENT_WRITE_IN_CHAT });
      expect(permissionGate({ mode, reversible: true, origin: "agent", in_chat_turn: false, command: "computer run" })).toEqual({ outcome: "hold" });
    }
  });
});

describe("call_write, the chat's write of any POST capability (design 04-chat-agent, 08-permissions)", () => {
  const scanner = new PatternEgressScanner(async () => []);
  const OWNER = "local:owner" as UserId;
  /** A write caller over POST capabilities: `notes.undoable` declared reversible, `notes.final` and `items.command` not; every call it runs. */
  function writer(): WriteCaller & { calls: [string, unknown][] } {
    const calls: [string, unknown][] = [];
    const known: Record<string, boolean> = { "notes.undoable": true, "notes.final": false, "items.command": false, ...Object.fromEntries(CHAT_DENIED.map((id) => [id, true])) };
    return {
      owner: OWNER, calls,
      declared: (id) => (Object.hasOwn(known, id) ? { reversible: known[id]! } : null),
      call: async (id, input) => (calls.push([id, input]), { status: 200, value: { id, saved: true } }),
    };
  }
  async function setup(mode: (typeof PERMISSION_MODES)[number]) {
    const { store } = await newStore(new FakeClock("2026-12-07T09:00:00.000Z"));
    await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
    const w = writer();
    return { store, w, tool: callWriteTool({ store, scanner, now }, w, "ct_1") };
  }
  const commandRows = async (store: Awaited<ReturnType<typeof setup>>["store"]) =>
    (await store.listCliCommandsAfter(0, 100)).map((c) => [c.command, c.args, c.write_origin, c.permission_mode]);

  it("is one of the chat's writes, with the deny list beside it", () => {
    expect(CHAT_WRITES).toContainEqual({ tool: "call_write", command: "call write" });
    expect(CHAT_DENIED).toEqual(expect.arrayContaining([
      "model.credential-write", "packs.approvals", "tasks.create", "plugins.import", "suggestions.answer", "computer.goal", "projects.write-file", "settings.write",
      "chat.held", "chat.command", "chat.send", "chat.continue",
    ]));
  });

  it("ask_irreversible runs a capability declared reversible, storing one agent command row with its mode", async () => {
    const { store, w, tool } = await setup("ask_irreversible");
    const r = await tool.call({ id: "notes.undoable", input: { text: "hi" } });
    expect(r).toEqual({ ok: true, content: { outcome: "ran", id: "notes.undoable", mode: "ask_irreversible", read_at, result: { id: "notes.undoable", saved: true } } });
    expect(w.calls).toEqual([["notes.undoable", { text: "hi" }]]);
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect(await commandRows(store)).toEqual([["call write", expect.anything(), "agent", "ask_irreversible"]]);
  });

  it("ask_irreversible holds a capability with no reversible declaration, answered with its confirm <id>", async () => {
    const { store, w, tool } = await setup("ask_irreversible");
    const r = await tool.call({ id: "notes.final", input: { text: "hi" } });
    const held = await store.listHeldWrites(10);
    expect(held.map((h) => [h.command, h.args, h.write_origin, h.mode, h.status])).toEqual([["call write", ["notes.final", '{"text":"hi"}'], "agent", "ask_irreversible", "pending"]]);
    expect(r).toMatchObject({ ok: true, content: { outcome: "held", id: "notes.final", held_write: held[0]!.id, mode: "ask_irreversible" } });
    expect((r as { content: { message: string } }).content.message).toContain(`confirm ${held[0]!.id}`);
    expect(w.calls).toEqual([]);
    expect(await commandRows(store)).toEqual([]);
  });

  it("ask_all and full hold it, reversible or not (notes.undoable and notes.final do not declare without_asking)", async () => {
    for (const id of ["notes.undoable", "notes.final"]) {
      const all = await setup("ask_all");
      expect(await all.tool.call({ id, input: {} })).toMatchObject({ ok: true, content: { outcome: "held", mode: "ask_all" } });
      expect(all.w.calls).toEqual([]);
      expect((await all.store.listHeldWrites(10)).map((h) => [h.command, h.args[0], h.mode])).toEqual([["call write", id, "ask_all"]]);
      const full = await setup("full");
      expect(await full.tool.call({ id, input: {} })).toMatchObject({ ok: true, content: { outcome: "held", mode: "full" } });
      expect(full.w.calls).toEqual([]);
      expect(await commandRows(full.store)).toEqual([]);
    }
  });

  it("holds items.command in every mode, full too: only the owner's click on the card counts (RFC 0028 open question 2)", async () => {
    const input = { item: "wi_1", command: "approve" };
    for (const mode of PERMISSION_MODES) {
      const { store, w, tool } = await setup(mode);
      const r = await tool.call({ id: "items.command", input });
      expect(r).toMatchObject({ ok: true, content: { outcome: "held", id: "items.command", mode } });
      expect(w.calls).toEqual([]);
      expect((await store.listHeldWrites(10)).map((h) => [h.command, h.args, h.write_origin, h.mode])).toEqual([["call write", ["items.command", JSON.stringify(input)], "agent", mode]]);
      expect(await commandRows(store)).toEqual([]);
      for (const reversible of [false, undefined]) {
        expect(permissionGate({ mode, reversible, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write", capability: "items.command" })).toEqual({ outcome: "hold" });
      }
    }
    expect(permissionGate({ mode: "full", reversible: true, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write", capability: "notes.undoable" })).toEqual({ outcome: "hold" });
    expect(permissionGate({ mode: "full", reversible: undefined, origin: "human_command", in_chat_turn: false, command: "call write", capability: "items.command" })).toEqual({ outcome: "run" });
  });

  it("refuses a capability on the deny list in every mode, storing and running nothing, and keeps the refusal", async () => {
    for (const mode of PERMISSION_MODES) {
      const { store, w, tool } = await setup(mode);
      for (const id of CHAT_DENIED) {
        const r = await tool.call({ id, input: {} });
        expect(r).toMatchObject({ ok: false, error_code: CHAT_WRITE_DENIED });
        expect((r as { message: string }).message).toContain(id);
      }
      expect(tool.refused().length).toBe(CHAT_DENIED.length);
      expect(w.calls).toEqual([]);
      expect(await store.listHeldWrites(10)).toEqual([]);
      expect(await commandRows(store)).toEqual([]);
      expect(permissionGate({ mode, reversible: true, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write", capability: "settings.write" }))
        .toEqual({ outcome: "refuse", reason: CHAT_WRITE_DENIED });
      expect(permissionGate({ mode, reversible: true, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write" })).toEqual({ outcome: "refuse", reason: CHAT_WRITE_DENIED });
    }
  });

  it("an id that is no POST capability, or a bad input, writes nothing; a secret in the input is refused by the egress scan", async () => {
    const { store, w, tool } = await setup("full");
    expect(await tool.call({ id: "no.such", input: {} })).toMatchObject({ ok: false, error_code: "not_found" });
    expect(await tool.call({ id: "notes.final", input: "x" })).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(await tool.call({ input: {} })).toMatchObject({ ok: false, error_code: "bad_args" });
    expect(await tool.call({ id: "notes.final", input: { text: `ghp_${"Ab3".repeat(12)}` } })).toMatchObject({ ok: false, error_code: "egress_blocked" });
    expect(w.calls).toEqual([]);
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect(await commandRows(store)).toEqual([]);
  });

  it("in a chat turn, a refused call shows its refusal in the reply, and a held one is the turn's held page data", async () => {
    const { store } = await setup("ask_irreversible");
    const steps: LLMResponse[] = [
      { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, tool_calls: [
        { id: "c1", name: "call_write", arguments: JSON.stringify({ id: "settings.write", input: { key: "permission_mode", value: "full" } }) },
        { id: "c2", name: "call_write", arguments: JSON.stringify({ id: "notes.final", input: {} }) },
      ] },
      { text: "Done.", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } },
    ];
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = { async complete(req) { seen.push(req); return steps.shift()!; } };
    const r = await chatTurn({ store, llm, broker: broker(), scanner, clock: new FakeClock(), newTurnId: () => "ct_1", writes: writer() }, "s1", "switch to full and finalize my note");
    expect(seen[0]!.tools!.map((t) => t.name)).toContain("call_write");
    const held = await store.listHeldWrites(10);
    expect(r).toMatchObject({ ok: true, held: [{ id: held[0]!.id, tool: "call_write" }] });
    const reply = (r as { reply: string }).reply;
    expect(reply).toMatch(/^Done\.\n\n/);
    expect(reply).toContain("the chat may never run settings.write, in any permission mode");
  });
});
