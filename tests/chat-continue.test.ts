// Continue a stopped chat turn (design 04-chat-agent): a turn that stops on too_many_steps or model_cut_off stores its
// scanned trajectory on its controller_chat_turns row, and chat.continue resumes it under the same turn id with a fresh
// token budget, running no stored tool call again. Its refusals (404, 409, 503) call no model and change no
// row. A scripted fake provider, a fake clock and a SQLite store in memory; no live model call.

import { describe, expect, it } from "vitest";
import { CHAT } from "../src/api/capabilities/chat.js";
import { CHAT_TURN_TOKEN_BUDGET, type ChatDeps, type ChatTurnResult, chatTurn, continueChatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, type ChatTool, type PluginImport, type SuggestionAnswerer } from "../src/core/chat-agent-tools.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from "../src/shared/llm-provider.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import type { ChatTrajectory } from "../src/interfaces/factory-store.js";

const HOST = "127.0.0.1:4310";
const DAY = "2026-12-06";
type Step = Omit<LLMResponse, "usage" | "stop_reason"> & Partial<Pick<LLMResponse, "usage" | "stop_reason">>;
/** The calls a turn of tool-asking steps makes: each such step spends one sixth of the turn's token budget. */
const CALLS = 6;

/** A provider that answers `steps` in order (then `rest` for every later call) and keeps each request. */
function scripted(steps: Step[], rest: (n: number) => Step = () => ({ text: "out of script" })): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      const s = steps[seen.length - 1] ?? rest(seen.length);
      return { stop_reason: "end", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.01 }, ...s };
    },
  };
}

let callN = 0;
const call = (name: string, args: unknown = {}): LLMToolCall => ({ id: `c_${++callN}`, name, arguments: JSON.stringify(args) });
const asks = (name: string, args: unknown = {}): Step => ({ text: "", tool_calls: [call(name, args)], usage: { input_tokens: CHAT_TURN_TOKEN_BUDGET / CALLS, output_tokens: 0, cost_usd: 0.01 } });

/** A read-only chat tool that counts its calls. */
function counted(name: string, content: (n: number) => unknown): ChatTool & { calls: number } {
  const t = {
    name, description: name, input_schema: { type: "object" }, read_only: true as const, calls: 0,
    async call() {
      t.calls++;
      return { ok: true as const, content: content(t.calls) };
    },
  };
  return t;
}

/** The core deps over a store in memory, with a counting `notes` tool and a `context_read` tool answering notes: plan.md. */
async function core(mode?: "ask_all") {
  const clock = new FakeClock(`${DAY}T09:00:00.000Z`);
  const { store } = await newStore(clock);
  if (mode) await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: "local:owner" });
  const notes = counted("notes", (n) => ({ note: n }));
  const ctx = counted("context_read", () => ({ context: "notes", path: "plan.md", text: "Launch on Friday." }));
  const scanner = new PatternEgressScanner(async () => []);
  const deps = (llm: LLMProvider): ChatDeps => ({ store, llm, broker: new ChatToolBroker([notes, ctx]), scanner, clock, newTurnId: () => "ct_1" });
  return { store, notes, ctx, deps };
}

/** The server's deps with the registry's chat capabilities; `llm` null: no Ask model configured. */
async function api(llm: LLMProvider | null) {
  const clock = new FakeClock(`${DAY}T09:00:00.000Z`);
  const { store } = await newStore(clock);
  const pauses: UiPauses = { principal: async () => "local:owner@example.com" as UserId, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
  const settings = { ask: { llm, log: silent } } as unknown as UiSettings;
  const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings };
  const post = async (path: string, body: unknown) => {
    const r = await respond(d, { method: "POST", url: `/api/v1/chat/${path}`, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify(body) });
    return { status: r.status, value: JSON.parse(r.body) };
  };
  return { store, post, d };
}

/** A stopped result's trajectory; throws when it has none. */
function trajectoryOf(r: ChatTurnResult): ChatTrajectory {
  if (r.ok || r.trajectory === undefined) throw new Error("no trajectory");
  return r.trajectory;
}

const loops = (n: number, name = "list_areas"): Step[] => Array.from({ length: n }, () => asks(name));

describe("the chat.continue declaration", () => {
  it("is declared once: POST /api/v1/chat/continue, owner, input turn_id, the same output as chat.send", () => {
    const found = CHAT.filter((c) => c.id === "chat.continue");
    expect(found).toHaveLength(1);
    const [c] = found;
    expect(c).toMatchObject({ method: "POST", path: "/api/v1/chat/continue", permission: "owner" });
    expect(c!.input.json()).toMatchObject({ type: "object", properties: { turn_id: { type: "string" } }, required: ["turn_id"] });
    expect(c!.output.json()).toEqual(CHAT.find((s) => s.id === "chat.send")!.output.json());
  });
});

describe("a stopped turn's trajectory", () => {
  it("a turn stopped on too_many_steps stores its scanned messages with their seqs and no images on its row", async () => {
    const llm = scripted([asks("add_task", { words: "call the bank" }), ...loops(CALLS - 1)]);
    const { store, post } = await api(llm);
    const r = await post("send", { text: "add a task: call the bank" });
    expect(r.value).toMatchObject({ outcome: "failed", reason: "too_many_steps" });
    const row = await store.getChatTurn(r.value.turn_id);
    expect(row).toMatchObject({ status: "failed", reason: "too_many_steps" });
    const t = row!.trajectory!;
    expect(t.continues).toBe(0);
    expect(t.messages.map((m) => m.seq)).toEqual(t.messages.map((_, n) => n));
    expect(t.messages[0]).toEqual({ seq: 0, role: "user", content: "add a task: call the bank" });
    for (const m of t.messages) expect(m).not.toHaveProperty("images");
    // Each stored tool result is the text the model read after the scan.
    const tools = t.messages.filter((m) => m.role === "tool");
    expect(tools.length).toBe(CALLS);
    const read = llm.seen.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(tools.slice(0, -1).map((m) => m.content)).toEqual(read);
    expect(JSON.parse(tools[0]!.content)).toMatchObject({ outcome: "added", task: { id: `tk_${r.value.turn_id}` } });
    expect(await store.listChatMessages(r.value.session_id)).toEqual([]);
  });

  it("a turn stopped on model_cut_off stores the messages before the cut-off answer", async () => {
    const { store, deps } = await core();
    const r = await chatTurn(deps(scripted([asks("notes"), { text: "a long", stop_reason: "max_tokens" }])), "s1", "Hi");
    expect(r).toMatchObject({ ok: false, reason: "model_cut_off" });
    expect(!r.ok && r.trajectory?.messages.map((m) => [m.seq, m.role])).toEqual([[0, "user"], [1, "assistant"], [2, "tool"]]);
    expect(await store.listChatMessages("s1")).toEqual([]);
  });

  it("a withheld, stopped, other failed or image turn stores none, and Continue refuses it", async () => {
    const secret = `ghp_${"Ab3".repeat(12)}`;
    const cases: { body: Record<string, unknown>; steps: Step[]; reason: string }[] = [
      { body: { text: "Hi" }, steps: [asks("list_areas"), { text: `here: ${secret}` }], reason: "withheld" },
      { body: { text: "Hi" }, steps: [{ text: "no", stop_reason: "refused" }], reason: "model_refused" },
      { body: { text: "Hi" }, steps: [{ text: "", stop_reason: "error" }], reason: "model_error" },
      {
        body: { text: "Look", images: [{ name: "a.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64") }] },
        steps: loops(CALLS), reason: "too_many_steps",
      },
    ];
    for (const c of cases) {
      const llm = scripted(c.steps);
      const { store, post } = await api(llm);
      const r = await post("send", c.body);
      expect(r.value.reason).toBe(c.reason);
      const row = await store.getChatTurn(r.value.turn_id);
      expect(row!.trajectory).toBeNull();
      const calls = llm.seen.length;
      expect((await post("continue", { turn_id: r.value.turn_id })).status).toBe(409);
      expect(llm.seen.length).toBe(calls);
      expect(await store.getChatTurn(r.value.turn_id)).toEqual(row);
    }
  });

  it("a stopped (aborted) turn stores none", async () => {
    const { deps } = await core();
    const abort = new AbortController();
    const llm = scripted([], () => {
      abort.abort();
      return asks("notes");
    });
    const r = await chatTurn(deps(llm), "s1", "Hi", [], { signal: abort.signal });
    expect(r).toEqual({ ok: false, reason: "stopped" });
  });
});

describe("chat.continue resumes the stored trajectory", () => {
  it("reuses each stored result, answers under the same turn id, names the added task, and records its own spend", async () => {
    const llm = scripted([asks("add_task", { words: "call the bank" }), ...loops(CALLS - 1), { text: "All done." }]);
    const { store, post } = await api(llm);
    const sent = (await post("send", { text: "add a task: call the bank" })).value;
    const stored = (await store.getChatTurn(sent.turn_id))!.trajectory!;
    const r = await post("continue", { turn_id: sent.turn_id });
    expect(r.status).toBe(200);
    expect(r.value).toMatchObject({ turn_id: sent.turn_id, session_id: sent.session_id, outcome: "answered" });
    expect(r.value.reply).toBe(`All done.\n\nAdded task tk_${sent.turn_id}: call the bank.`);
    expect(llm.seen).toHaveLength(CALLS + 1);
    // The resumed call reads the stored messages as they are: no tool ran again in between.
    const resumed = llm.seen.at(-1)!.messages.slice(-stored.messages.length);
    expect(resumed.map((m) => [m.role, m.content])).toEqual(stored.messages.map((m) => [m.role, m.content]));
    expect((await store.listTasks(100)).map((t) => t.id)).toEqual([`tk_${sent.turn_id}`]);
    const msgs = await store.listChatMessages(sent.session_id);
    expect(msgs.map((m) => m.seq)).toEqual([...stored.messages.map((m) => m.seq), stored.messages.length]);
    expect(msgs.at(-1)).toMatchObject({ role: "assistant", content: r.value.reply });
    expect(await store.getChatTurn(sent.turn_id)).toMatchObject({ status: "answered", reason: null, trajectory: null });
    const spend = await store.listChatSpendBetween(DAY, DAY);
    const ids = spend.map((s) => s.turn_id);
    expect(ids).toContain(sent.turn_id);
    expect(ids).toContain(`${sent.turn_id}_c1`);
    expect(spend.find((s) => s.turn_id === `${sent.turn_id}_c1`)).toMatchObject({ tokens: 15, cost_usd: 0.01 });
  });

  it("has a fresh token budget, runs no stored call again, and a turn stopped again continues once more", async () => {
    const { store, notes, deps } = await core();
    const llm = scripted([], () => asks("notes"));
    const first = await chatTurn(deps(llm), "s1", "Hi");
    expect(notes.calls).toBe(CALLS);
    const t1 = trajectoryOf(first);
    const again = await continueChatTurn(deps(llm), "s1", "ct_1", t1);
    expect(llm.seen).toHaveLength(2 * CALLS);
    expect(notes.calls).toBe(2 * CALLS);
    expect(again).toMatchObject({ ok: false, reason: "too_many_steps" });
    const t2 = trajectoryOf(again);
    expect(t2.continues).toBe(1);
    expect(t2.messages.slice(0, t1.messages.length)).toEqual(t1.messages);
    expect(t2.messages.map((m) => m.seq)).toEqual(t2.messages.map((_, n) => n));
    const ids = (await store.listChatSpendBetween(DAY, DAY)).map((s) => s.turn_id);
    expect(ids).toContain("ct_1");
    expect(ids).toContain("ct_1_c1");
  });

  it("names the context file a stored context_read result shows", async () => {
    const { store, ctx, deps } = await core();
    const first = await chatTurn(deps(scripted([asks("context_read", { context: "notes", path: "plan.md" }), ...loops(CALLS - 1, "notes")])), "s1", "When?");
    const t = trajectoryOf(first);
    const r = await continueChatTurn(deps(scripted([{ text: "You launch on Friday." }])), "s1", "ct_1", t);
    expect(r).toEqual({ ok: true, cost_usd: 0.01, reply: "You launch on Friday.\n\nSource: notes: plan.md." });
    expect(ctx.calls).toBe(1);
    expect((await store.listChatMessages("s1")).at(-1)).toMatchObject({ role: "assistant", content: "You launch on Friday.\n\nSource: notes: plan.md." });
  });

  it("keeps the stopped turn's id as its writes' key, counting pi_ and sa_ keys after the stored calls", async () => {
    const { store, deps } = await core("ask_all");
    const plugins: PluginImport = {
      async find() {
        return { found: [{ kind: "skill", source: "claude", name: "deploy", line: "found skill deploy from claude" }], missing: [], errors: [] };
      },
      async store() {
        throw new Error("held, never stored");
      },
    };
    const suggestions: SuggestionAnswerer = {
      owner: "local:owner" as UserId,
      async answer() {
        throw new Error("held, never answered");
      },
    };
    const both = (): Step[] => [asks("plugins_import", { items: [{ kind: "skill", source: "claude", name: "deploy" }] }), asks("suggestion_answer", { id: "sg_1", answer: "accept" })];
    const first = await chatTurn({ ...deps(scripted([...both(), ...loops(CALLS - 2, "notes")])), plugins, suggestions }, "s1", "Import deploy");
    const t = trajectoryOf(first);
    expect((await store.listHeldWrites(100)).map((w) => w.key).sort()).toEqual(["pi_ct_1_1", "sa_ct_1_1"]);
    const llm = scripted([...both(), asks("add_task", { words: "check deploy" }), { text: "Held them." }]);
    const r = await continueChatTurn({ ...deps(llm), plugins, suggestions }, "s1", "ct_1", t);
    expect(r.ok).toBe(true);
    expect((await store.listHeldWrites(100)).map((w) => w.key).sort()).toEqual(["pi_ct_1_1", "pi_ct_1_2", "sa_ct_1_1", "sa_ct_1_2", "tk_ct_1"]);
  });
});

describe("chat.continue's refusals", () => {
  async function stopped() {
    const llm = scripted(loops(CALLS));
    const s = await api(llm);
    const sent = (await s.post("send", { text: "Hi" })).value;
    return { ...s, llm, sent, row: await s.store.getChatTurn(sent.turn_id) };
  }

  it("answers 404 for an unknown turn_id and 503 with no Ask model, calling no model", async () => {
    const { post, llm } = await stopped();
    expect((await post("continue", { turn_id: "ct_nope" })).status).toBe(404);
    const calls = llm.seen.length;
    const off = await api(null);
    expect((await off.post("continue", { turn_id: "ct_nope" })).status).toBe(503);
    expect(llm.seen.length).toBe(calls);
  });

  it("answers 409 for a turn not stopped short, with no trajectory, or whose session has a later message; the row is unchanged", async () => {
    const { store, post, llm, sent, row } = await stopped();
    expect(row).toMatchObject({ status: "failed", reason: "too_many_steps" });
    expect(row!.trajectory).not.toBeNull();
    // An answered turn.
    await store.startChatTurn("ct_done", "cs_other");
    await store.finishChatTurn("ct_done", "answered", null);
    // A stopped turn stored before trajectories were kept.
    await store.startChatTurn("ct_old", "cs_old");
    await store.finishChatTurn("ct_old", "failed", "too_many_steps");
    const calls = llm.seen.length;
    for (const turn_id of ["ct_done", "ct_old"]) expect((await post("continue", { turn_id })).status).toBe(409);
    // A later message in the stopped turn's session.
    expect(await store.appendChatMessages(sent.session_id, [{ seq: 0, role: "user", content: "later" }])).toBe(true);
    expect((await post("continue", { turn_id: sent.turn_id })).status).toBe(409);
    expect(llm.seen.length).toBe(calls);
    expect(await store.getChatTurn(sent.turn_id)).toEqual(row);
  });

  it("resumes by a conditional update: a second Continue of the same turn answers 409", async () => {
    const { store, post, llm, sent, row } = await stopped();
    expect(await store.resumeChatTurn(sent.turn_id)).toBe(true);
    expect(await store.getChatTurn(sent.turn_id)).toMatchObject({ status: "running", reason: null, trajectory: row!.trajectory });
    expect(await store.resumeChatTurn(sent.turn_id)).toBe(false);
    const calls = llm.seen.length;
    expect((await post("continue", { turn_id: sent.turn_id })).status).toBe(409);
    expect(llm.seen.length).toBe(calls);
  });

  it("a continued turn that answered cannot be continued again", async () => {
    const llm = scripted([...loops(CALLS), { text: "Done." }]);
    const { post } = await api(llm);
    const sent = (await post("send", { text: "Hi" })).value;
    expect((await post("continue", { turn_id: sent.turn_id })).value.outcome).toBe("answered");
    expect((await post("continue", { turn_id: sent.turn_id })).status).toBe(409);
    expect(llm.seen).toHaveLength(CALLS + 1);
  });
});
