// The chat capabilities (design 04-chat-agent, 09-api-registry): chat.send runs one chat turn with the Ask model and
// stores one controller_chat_turns row (running, then answered, refused or failed); chat.transcript and chat.turns
// read only. Driven through the server (respond), so the registry's guards, schemas and Withholder apply. A scripted
// fake provider and a SQLite store in memory, as in tests/chat-agent.test.ts; no live model call.

import { describe, expect, it } from "vitest";
import { localWithOffset } from "../src/shared/plain-words.js";
import { CHAT, CHAT_SEND_MAX_BODY, CHAT_TURNS_LIMIT } from "../src/api/capabilities/chat.js";
import { DECLARATIONS, REGISTRY } from "../src/api/index.js";
import { API_VERSION, registryMaxBody, sendable } from "../src/api/registry.js";
import { MAX_IMAGE_BYTES } from "../src/shared/attachments.js";
import type { UserId, WorkItemPatch } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { ChatTurnRecord } from "../src/interfaces/factory-store.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond, startUi } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { issueRef, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

const HOST = "127.0.0.1:4310";
const SECRET = `ghp_${"Ab3".repeat(12)}`;

type Step = Omit<LLMResponse, "usage" | "stop_reason"> & Partial<Pick<LLMResponse, "usage" | "stop_reason">>;
/** A provider that answers `steps` in order, keeps each request and runs `during` inside each call. */
function scripted(steps: Step[], during: () => Promise<void> = async () => {}): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      await during();
      const s = steps[seen.length - 1] ?? { text: "out of script" };
      return { stop_reason: "end", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.01 }, ...s };
    },
  };
}

/** The server's deps with the registry's chat capabilities; `llm` null: no Ask model configured; `known`: the stored secret values. */
async function setup(llm: LLMProvider | null, known: readonly string[] = []) {
  const clock = new FakeClock("2026-11-26T09:00:00.000Z");
  const { store } = await newStore(clock);
  const pauses: UiPauses = { principal: async () => "local:owner@example.com" as UserId, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
  const settings = { ask: { llm, log: silent }, resolveProject: async () => null, repo: { owner: "o", name: "r" } } as unknown as UiSettings;
  const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => known), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings };
  const post = (body: unknown) =>
    respond(d, { method: "POST", url: "/api/v1/chat/send", host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify(body) });
  const send = async (body: unknown) => {
    const r = await post(body);
    return { status: r.status, value: JSON.parse(r.body) };
  };
  const get = async (url: string) => {
    const r = await respond(d, { method: "GET", url, host: HOST });
    return { status: r.status, value: JSON.parse(r.body) };
  };
  const turns = (): Promise<ChatTurnRecord[]> => store.listChatTurns(1000);
  return { store, clock, post, send, get, turns, d };
}

describe("the chat declarations", () => {
  it("declares chat.send, chat.continue, chat.transcript, chat.image, chat.turns, chat.decision, chat.command, chat.held, chat.mode and chat.starters, owner-only with schemas and a description, listed in src/api/index.ts", () => {
    const ids = ["chat.send", "chat.continue", "chat.transcript", "chat.image", "chat.turns", "chat.decision", "chat.command", "chat.held", "chat.held-result", "chat.mode", "chat.starters"];
    expect(CHAT.map((c) => c.id)).toEqual(expect.arrayContaining(ids));
    for (const c of CHAT) {
      expect(c.permission).toBe("owner");
      expect(c.description.length).toBeGreaterThan(0);
      expect(c.input.json()).toMatchObject({ type: "object" });
      expect(c.output.json()).toMatchObject({ type: "object" });
      expect(DECLARATIONS).toContain(c);
    }
    expect(CHAT.filter((c) => c.method === "POST").map((c) => c.id)).toEqual(expect.arrayContaining(["chat.send", "chat.continue", "chat.command", "chat.held"]));
  });
});

describe("chat.send", () => {
  it("with no session_id starts a new session and answers its turn id, session id, outcome and reply; the row ends answered", async () => {
    const seenStatus: string[] = [];
    let probe: () => Promise<ChatTurnRecord[]> = async () => [];
    const llm = scripted([{ text: "One area: chat." }], async () => {
      seenStatus.push(...(await probe()).map((t) => `${t.status} ${t.phase}`));
    });
    const { send, turns } = await setup(llm);
    probe = turns;
    const r = await send({ text: "What can you do?" });
    expect(r.status).toBe(200);
    expect(r.value).toEqual({ turn_id: expect.stringMatching(/^ct_[0-9a-f-]{36}$/), session_id: expect.stringMatching(/^cs_[0-9a-f-]{36}$/), outcome: "answered", reply: "One area: chat.", cost_usd: 0.01, duration_ms: 0, timing: { model_calls: [{ start_ms: 0, ms: 0 }], reads: [] } });
    // Running, writing, while the model was called; answered after, its phase cleared.
    expect(seenStatus).toEqual(["running writing"]);
    const rows = await turns();
    expect(rows).toEqual([{ turn_id: r.value.turn_id, session_id: r.value.session_id, status: "answered", phase: null, reason: null, preview: "What can you do?", created_at: "2026-11-26T09:00:00.000Z", finished_at: "2026-11-26T09:00:00.000Z", item_ids: null }]);
  });

  it("keeps a given session, and the spend row uses the turn's own id", async () => {
    const { send, store } = await setup(scripted([{ text: "First." }, { text: "Second." }]));
    const first = await send({ text: "Hi" });
    const second = await send({ session_id: first.value.session_id, text: "Again" });
    expect(second.value).toMatchObject({ session_id: first.value.session_id, outcome: "answered", reply: "Second." });
    expect(second.value.turn_id).not.toBe(first.value.turn_id);
    const spend = await store.listChatSpendBetween("2026-11-26", "2026-11-26");
    expect(spend.map((s) => s.turn_id)).toEqual(expect.arrayContaining([first.value.turn_id, second.value.turn_id]));
  });

  it("answers refused with no reply text when the turn is withheld; the row ends refused, reason withheld", async () => {
    const { send, turns } = await setup(scripted([{ text: `Here: ${SECRET}` }]));
    const r = await send({ text: "Tell me." });
    expect(r.status).toBe(200);
    expect(r.value).toMatchObject({ outcome: "refused", reason: "withheld" });
    expect(r.value).not.toHaveProperty("reply");
    expect(JSON.stringify(r.value)).not.toContain(SECRET);
    expect(await turns()).toEqual([expect.objectContaining({ turn_id: r.value.turn_id, status: "refused", reason: "withheld" })]);
  });

  it("refuses a tool call to an unknown or write tool without running it, and still answers", async () => {
    const llm = scripted([{ text: "", tool_calls: [{ id: "c1", name: "git.store_branch", arguments: "{}" }] }, { text: "I cannot." }]);
    const { send } = await setup(llm);
    const r = await send({ text: "Push it." });
    expect(r.value).toMatchObject({ outcome: "answered", reply: "I cannot." });
    expect(llm.seen[0]!.tools!.map((t) => t.name)).not.toContain("git.store_branch");
    expect(llm.seen[1]!.messages.find((m) => m.tool_call_id === "c1")!.content).toMatch(/not a read-only tool/);
  });

  it("answers failed with the turn's reason on a provider error or too many steps", async () => {
    const { send, turns } = await setup(scripted([{ text: "", stop_reason: "error" }]));
    const r = await send({ text: "Hi" });
    expect(r.value).toMatchObject({ outcome: "failed", reason: "model_error" });
    expect(r.value).not.toHaveProperty("reply");
    expect(await turns()).toEqual([expect.objectContaining({ status: "failed", reason: "model_error", finished_at: expect.any(String) })]);
  });

  it("a thrown error answers failed, reason error, and leaves the row failed, never running", async () => {
    const llm: LLMProvider = { complete: async () => { throw new Error("boom"); } };
    const { send, turns } = await setup(llm);
    const r = await send({ text: "Hi" });
    expect(r.status).toBe(200);
    expect(r.value).toMatchObject({ outcome: "failed", reason: "error" });
    const rows = await turns();
    expect(rows).toEqual([expect.objectContaining({ turn_id: r.value.turn_id, status: "failed", reason: "error" })]);
    expect(rows.map((t) => t.status)).not.toContain("running");
  });

  it("answers the provider's words as detail on a failed model call, and a thrown error's message when the scan finds nothing", async () => {
    const { send } = await setup(scripted([{ text: "claude-cli: Not logged in · Please run /login", stop_reason: "error" }]));
    expect((await send({ text: "Hi" })).value).toMatchObject({ outcome: "failed", reason: "model_error", detail: "claude-cli: Not logged in · Please run /login" });
    const thrown = await setup({ complete: async () => { throw new Error("every LLM provider failed: claude-cli: spawn claude ENOENT"); } });
    expect((await thrown.send({ text: "Hi" })).value).toMatchObject({ outcome: "failed", reason: "error", detail: "every LLM provider failed: claude-cli: spawn claude ENOENT" });
    const leaky = await setup({ complete: async () => { throw new Error(`bad token ${SECRET}`); } });
    const r = await leaky.send({ text: "Hi" });
    expect(r.value).toMatchObject({ outcome: "failed", reason: "error" });
    expect(r.value).not.toHaveProperty("detail");
  });

  it("answers a missing model credential as reason setup_missing with no detail, also when the fallback chain wraps it", async () => {
    const missing = Object.assign(new Error("no model credential in the secret file (docs/setup.md §3): one of A_B_C_D (run: npm run setup)"), { code: "setup_missing" });
    for (const err of [missing, new Error("every LLM provider failed: x", { cause: missing })]) {
      const { send, turns } = await setup({ complete: async () => { throw err; } });
      const r = await send({ text: "Hi" });
      expect(r.value).toMatchObject({ outcome: "failed", reason: "setup_missing" });
      expect(r.value).not.toHaveProperty("detail");
      expect(await turns()).toEqual([expect.objectContaining({ status: "failed", reason: "setup_missing" })]);
    }
  });

  it("with no Ask model configured refuses and stores no turn row", async () => {
    const { send, turns, store } = await setup(null);
    const r = await send({ text: "Hi" });
    expect(r.status).toBe(503);
    expect(r.value.error).toMatch(/no model/);
    expect(await turns()).toEqual([]);
    expect(await store.listChatSpendBetween("2026-01-01", "2026-12-31")).toEqual([]);
  });
});

describe("what a turn cost and how long it took", () => {
  it("only an answered turn carries its calls' cost and the injected clock's time; a call with no cost makes the cost null", async () => {
    let tick = () => {};
    const llm = scripted([{ text: "", tool_calls: [{ id: "c1", name: "no.such_tool", arguments: "{}" }] }, { text: "Done." }, { text: "Again.", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }], async () => tick());
    const { send, clock } = await setup(llm);
    tick = () => clock.advance(3000);
    expect((await send({ text: "Hi" })).value).toMatchObject({ outcome: "answered", cost_usd: 0.02, duration_ms: 6000 });
    expect((await send({ text: "And now?" })).value).toMatchObject({ outcome: "answered", cost_usd: null, duration_ms: 3000 });
    // A refused and a failed turn carry neither.
    const other = await setup(scripted([{ text: `Here: ${SECRET}` }, { text: "", stop_reason: "error" }]));
    for (const outcome of ["refused", "failed"]) {
      const { value } = await other.send({ text: "Hi" });
      expect(value.outcome).toBe(outcome);
      expect(value).not.toHaveProperty("cost_usd");
      expect(value).not.toHaveProperty("duration_ms");
    }
  });
});

describe("chat.starters", () => {
  const system = { kind: "system" as const, id: "system:test" };
  type Setup = Awaited<ReturnType<typeof setup>>;
  const add = async ({ store, clock }: Setup, n: number, title: string, patch: WorkItemPatch = {}) => {
    clock.advance(1000);
    const { item } = await store.createWorkItem({ source: issueRef(n), title, requester_id: "local:owner@example.com" as UserId, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { ...patch, tier: 2 } });
    if (!r.ok) throw new Error("setup");
    return item.id;
  };
  const suggest = ({ store }: Setup, title: string) => store.insertSuggestion({ kind: "feedback", title, body: "b", evidence: "e", proposed_action: "{}" });
  const WAITS: WorkItemPatch = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };

  it("with an empty store answers no rows", async () => {
    expect(await (await setup(null)).get("/api/v1/chat/starters")).toEqual({ status: 200, value: { starters: [] } });
  });

  it("answers two of each source: what needs the owner, new suggestions, then the open items changed last", async () => {
    const h = await setup(null);
    for (const n of [1, 2, 3]) await add(h, n, `Waits ${n}`, WAITS);
    for (const n of [4, 5, 6]) await add(h, n, `Open ${n}`);
    await add(h, 7, "Finished", { stage: "CLOSED", close_reason: "completed" });
    for (const n of [1, 2, 3]) await suggest(h, `Suggestion ${n}`);
    const answered = await suggest(h, "Answered");
    await h.store.answerSuggestion({ id: answered.id, answer: "dismiss", reason: null, by: "local:owner@example.com" as UserId });
    const { value } = await h.get("/api/v1/chat/starters");
    const rows = value.starters as { kind: string; id: string; title: string; state: string }[];
    expect(rows.map((r) => [r.kind, r.title.replace(/\d/, ""), r.state])).toEqual([
      ["item", "Waits ", "needs_approval"], ["item", "Waits ", "needs_approval"],
      ["suggestion", "Suggestion ", "new"], ["suggestion", "Suggestion ", "new"],
      ["item", "Open ", expect.any(String)], ["item", "Open ", expect.any(String)],
    ]);
    expect(rows.slice(2).map((r) => r.title)).toEqual(["Suggestion 3", "Suggestion 2", "Open 6", "Open 5"]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(6);
  });
});

describe("chat.starters system needs", () => {
  it("lists a system need (the missing model credential) first in the needs group, at most 2 there, each item with its reason_code", async () => {
    const h = await setup(null);
    await h.store.pauseClaims(new Date(h.clock.now().getTime() + 3_600_000).toISOString() as never, "model_credential" as never);
    const { value } = await h.get("/api/v1/chat/starters");
    const rows = value.starters as { kind: string; id: string; title: string; state: string }[];
    expect(rows[0]).toEqual({ kind: "system", id: "model_credential", title: "Add a model credential", state: "model_credential" });
    expect(rows.filter((r) => r.kind === "system").length).toBeLessThanOrEqual(2);
  });
});

describe("chat.mode's project and model", () => {
  const provider = (plugin: string, models: Record<string, string> | null) => ({ interface: "llm", plugin, selected: true, endpoint: null, models });
  const read = async (providers: unknown[]) => {
    const h = await setup(scripted([]));
    Object.assign(h.d.settings!, { repo: { owner: "acme", name: "shop" }, base: { file: { models: { cheap: "haiku", standard: "sonnet", strong: "opus" } }, layers: { defaults: {}, projects: {} } }, editFile: { capabilities: async () => ({ skill_folders: [], tools: [], providers }) } });
    return (await h.get("/api/v1/chat/mode")).value;
  };

  it("names the repository and the one selected Model plugin's model: its own, else the file's; none when several may answer", async () => {
    expect(await read([provider("claude-cli", null)])).toMatchObject({ project: "shop", model: "sonnet" });
    expect(await read([provider("openai-compatible", { standard: "small-1" })])).toMatchObject({ model: "small-1" });
    expect(await read([provider("claude-cli", null), provider("openai-compatible", { standard: "small-1" })])).not.toHaveProperty("model");
  });
});

describe("chat.transcript and chat.turns", () => {
  it("chat.transcript answers a session's messages in order, none for an unknown session, and writes no row", async () => {
    const { send, get, turns } = await setup(scripted([{ text: "Hello." }]));
    const sent = await send({ text: "Hi" });
    const before = await turns();
    const t = await get(`/api/v1/chat/transcript?session_id=${sent.value.session_id}`);
    expect(t.status).toBe(200);
    expect(t.value.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([["user", "Hi"], ["assistant", "Hello."]]);
    expect((await get("/api/v1/chat/transcript?session_id=cs_none")).value).toEqual({ messages: [] });
    await get("/api/v1/chat/turns");
    expect(await turns()).toEqual(before);
  });

  it("chat.turns lists turns newest first, at most limit, each with its id, session, status, reason and times", async () => {
    const { send, get, clock } = await setup(scripted([{ text: "a" }, { text: "", stop_reason: "error" }, { text: "c" }]));
    const ids: string[] = [];
    for (const text of ["one", "two", "three"]) {
      ids.push((await send({ text })).value.turn_id);
      clock.advance(1000);
    }
    const all = await get("/api/v1/chat/turns");
    expect(all.status).toBe(200);
    expect(all.value.turns.map((t: ChatTurnRecord) => t.turn_id)).toEqual([...ids].reverse());
    expect(all.value.turns[1]).toEqual({ turn_id: ids[1], session_id: expect.stringMatching(/^cs_/), status: "failed", phase: null, reason: "model_error", preview: null, created_at: "2026-11-26T09:00:01.000Z", finished_at: "2026-11-26T09:00:01.000Z", item_ids: null });
    expect(all.value.turns[0]).toMatchObject({ preview: "three" });
    expect(all.value.turns[0]).toMatchObject({ status: "answered", reason: null });
    const two = await get("/api/v1/chat/turns?limit=2");
    expect(two.value.turns.map((t: ChatTurnRecord) => t.turn_id)).toEqual([ids[2], ids[1]]);
  });

  it("chat.turns answers a running turn's phase, null once it ends, on the same capability and API version", async () => {
    const { get, store } = await setup(scripted([]));
    await store.startChatTurn("ct_run", "cs_1");
    expect((await get("/api/v1/chat/turns?limit=1")).value.turns[0]).toMatchObject({ turn_id: "ct_run", status: "running", phase: null });
    expect(await store.setChatTurnPhase("ct_run", "reading")).toBe(true);
    expect((await get("/api/v1/chat/turns?limit=1")).value.turns[0]).toMatchObject({ turn_id: "ct_run", status: "running", phase: "reading" });
    await store.finishChatTurn("ct_run", "answered", null);
    expect((await get("/api/v1/chat/turns?limit=1")).value.turns[0]).toMatchObject({ turn_id: "ct_run", status: "answered", phase: null });
    expect(CHAT.find((c) => c.id === "chat.turns")!.description).toMatch(/phase/);
    expect(API_VERSION).toBe("1");
  });

  it("chat.turns gives each turn its session's preview: the first question without the context line, cut to 120 characters", async () => {
    const { store, get } = await setup(null);
    const long = `${"word ".repeat(40)}end`;
    await store.appendChatMessages("cs_1", [
      { seq: 0, role: "user", content: "About item: “X”, state Running, stage implement.\n\nWhat is this?" },
      { seq: 1, role: "assistant", content: "A build task." },
      { seq: 2, role: "user", content: "And later?" },
    ]);
    await store.appendChatMessages("cs_2", [{ seq: 0, role: "user", content: long }]);
    await store.startChatTurn("ct_1", "cs_1");
    await store.startChatTurn("ct_2", "cs_2");
    await store.startChatTurn("ct_3", "cs_1");
    await store.startChatTurn("ct_4", "cs_none");
    const { turns } = (await get("/api/v1/chat/turns")).value as { turns: { turn_id: string; preview: string | null }[] };
    const byId = Object.fromEntries(turns.map((t) => [t.turn_id, t.preview]));
    expect(byId.ct_1).toBe("What is this?");
    expect(byId.ct_3).toBe("What is this?");
    expect(byId.ct_2).toHaveLength(120);
    expect(byId.ct_2!.endsWith("…")).toBe(true);
    expect(long.startsWith(byId.ct_2!.slice(0, -1))).toBe(true);
    expect(byId.ct_4).toBeNull();
  });

  it("chat.turns takes a limit only: no search or query input", () => {
    const turns = CHAT.find((c) => c.id === "chat.turns")!;
    expect(Object.keys((turns.input.json() as { properties: Record<string, unknown> }).properties)).toEqual(["limit"]);
  });

  it("chat.turns defaults to at most CHAT_TURNS_LIMIT turns", async () => {
    const { store, get } = await setup(null);
    for (let i = 0; i < CHAT_TURNS_LIMIT + 1; i++) await store.startChatTurn(`ct_${i}`, "cs_1");
    expect((await get("/api/v1/chat/turns")).value.turns.length).toBe(CHAT_TURNS_LIMIT);
  });
});

describe("the chat turn store", () => {
  it("starts a turn once and ends only a running turn", async () => {
    const { store } = await setup(null);
    expect(await store.startChatTurn("ct_1", "cs_1")).toBe(true);
    expect(await store.startChatTurn("ct_1", "cs_2")).toBe(false);
    expect(await store.finishChatTurn("ct_1", "answered", null)).toBe(true);
    expect(await store.finishChatTurn("ct_1", "failed", "error")).toBe(false);
    expect(await store.finishChatTurn("ct_none", "failed", "error")).toBe(false);
    expect(await store.listChatTurns(10)).toEqual([expect.objectContaining({ turn_id: "ct_1", session_id: "cs_1", status: "answered", reason: null, preview: null })]);
  });

  it("reads each turn's preview, its session's first user message, in the same read; null without text", async () => {
    const { store } = await setup(null);
    await store.startChatTurn("ct_1", "cs_1");
    await store.startChatTurn("ct_2", "cs_2");
    await store.startChatTurn("ct_3", "cs_3");
    await store.appendChatMessages("cs_1", [{ seq: 0, role: "user", content: "First question" }, { seq: 1, role: "assistant", content: "Reply" }, { seq: 2, role: "user", content: "Second" }]);
    await store.appendChatMessages("cs_2", [{ seq: 0, role: "user", content: "" }]);
    const byId = new Map((await store.listChatTurns(10)).map((t) => [t.turn_id, t.preview]));
    expect(byId.get("ct_1")).toBe("First question");
    expect(byId.get("ct_2")).toBeNull();
    expect(byId.get("ct_3")).toBeNull();
  });
});

// ---- Images (design 04-chat-agent) ----

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A png's bytes as base64: its signature, then `body` (distinct per image, so the order can be checked). */
const png = (body: string, size?: number): string => {
  const b = Buffer.alloc(size ?? PNG_MAGIC.length + body.length);
  Buffer.from(PNG_MAGIC).copy(b);
  Buffer.from(body, "latin1").copy(b, PNG_MAGIC.length);
  return b.toString("base64");
};
const GIF = Buffer.from("GIF89a....").toString("base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString("base64");

describe("chat.send with replace_last_turn", () => {
  /** A session of two answered turns, the second with an image. */
  async function twoTurns(steps: Step[]) {
    const llm = scripted([{ text: "First." }, { text: "Wrong answer." }, ...steps]);
    const s = await setup(llm);
    const first = await s.send({ text: "Hi" });
    const session_id = first.value.session_id as string;
    await s.send({ session_id, text: "Wrong?", images: [{ name: "old.gif", data: GIF }] });
    const transcript = async () => (await s.get(`/api/v1/chat/transcript?session_id=${session_id}`)).value.messages as { content: string; images?: { id: string }[] }[];
    const imageId = (await transcript())[2]!.images![0]!.id;
    return { ...s, llm, session_id, transcript, imageId };
  }

  it("when answered, removes the newest owner message, its reply and its images, and stores the new turn; spend rows are kept", async () => {
    const s = await twoTurns([{ text: "Right answer." }]);
    const r = await s.send({ session_id: s.session_id, text: "Right?", replace_last_turn: true });
    expect(r.value).toMatchObject({ session_id: s.session_id, outcome: "answered", reply: "Right answer." });
    // The model never saw the replaced turn.
    expect(s.llm.seen[2]!.messages.map((m) => m.content)).toEqual(["Hi", "First.", "Right?"]);
    expect((await s.transcript()).map((m) => m.content)).toEqual(["Hi", "First.", "Right?", "Right answer."]);
    expect((await s.get(`/api/v1/chat/image?id=${s.imageId}`)).status).toBe(404);
    expect(await s.store.listChatSpendBetween("2026-11-26", "2026-11-26")).toHaveLength(3);
  });

  it("a refused or failed turn removes nothing", async () => {
    for (const step of [{ text: `Here: ${SECRET}` }, { text: "", stop_reason: "error" as const }]) {
      const s = await twoTurns([step]);
      const before = await s.transcript();
      const r = await s.send({ session_id: s.session_id, text: "Right?", replace_last_turn: true });
      expect(r.value.outcome).not.toBe("answered");
      expect(await s.transcript()).toEqual(before);
      expect((await s.get(`/api/v1/chat/image?id=${s.imageId}`)).status).toBe(200);
    }
  });

  it("with no session_id, or a session with no owner message, is refused with 400 and stores nothing", async () => {
    const { send, turns, store, llm } = await (async () => { const llm = scripted([]); return { ...(await setup(llm)), llm }; })();
    const none = await send({ text: "Right?", replace_last_turn: true });
    expect(none.status).toBe(400);
    const unknown = await send({ session_id: "cs_none", text: "Right?", replace_last_turn: true });
    expect(unknown.status).toBe(400);
    expect(await turns()).toEqual([]);
    expect(await store.listChatMessages("cs_none")).toEqual([]);
    expect(llm.seen).toEqual([]);
  });

  it("chat.send's description names replace_last_turn", () => {
    expect(CHAT.find((c) => c.id === "chat.send")!.description).toContain("replace_last_turn");
  });
});

describe("chat.send with images", () => {
  it("sends the images to the model after the text, in order; stores them with the message; chat.transcript names them and chat.image answers their bytes", async () => {
    const llm = scripted([{ text: "Two screenshots: a login and an error." }]);
    const { send, get } = await setup(llm);
    const images = [{ name: "login.png", data: png("first") }, { name: "C:\\shots\\error.jpg", data: JPEG }];
    const r = await send({ text: "What do these show?", images });
    expect(r.status).toBe(200);
    expect(r.value).toMatchObject({ outcome: "answered", reply: "Two screenshots: a login and an error." });
    expect(r.value).not.toHaveProperty("images_withheld");
    const user = llm.seen[0]!.messages.at(-1)!;
    expect(user).toEqual({ role: "user", content: "What do these show?", images: [{ media_type: "image/png", data: images[0]!.data }, { media_type: "image/jpeg", data: JPEG }] });

    const t = await get(`/api/v1/chat/transcript?session_id=${r.value.session_id}`);
    const refs = t.value.messages[0].images;
    expect(refs).toEqual([
      { id: expect.stringMatching(/^at_/), name: "login.png", media_type: "image/png", size_bytes: 13 },
      { id: expect.stringMatching(/^at_/), name: "error.jpg", media_type: "image/jpeg", size_bytes: 6 },
    ]);
    expect(JSON.stringify(t.value)).not.toContain(JPEG);
    expect(t.value.messages[1]).not.toHaveProperty("images");
    const one = await get(`/api/v1/chat/image?id=${refs[0].id}`);
    expect(one).toEqual({ status: 200, value: { id: refs[0].id, name: "login.png", media_type: "image/png", size_bytes: 13, data: images[0]!.data } });
    expect((await get("/api/v1/chat/image?id=at_none")).status).toBe(404);
  });

  it("takes a message of images only, and a later turn sends the earlier images again with their message", async () => {
    const llm = scripted([{ text: "A chart." }, { text: "It rises." }]);
    const { send } = await setup(llm);
    const first = await send({ text: "", images: [{ name: "chart.gif", data: GIF }] });
    expect(first.value).toMatchObject({ outcome: "answered", reply: "A chart." });
    expect(llm.seen[0]!.messages).toEqual([{ role: "user", content: "", images: [{ media_type: "image/gif", data: GIF }] }]);
    await send({ session_id: first.value.session_id, text: "Up or down?" });
    expect(llm.seen[1]!.messages.map((m) => [m.content, m.images?.length ?? 0])).toEqual([["", 1], ["A chart.", 0], ["Up or down?", 0]]);
  });

  it("refuses a sixth image, another type or a file over 5 MB, naming the file; nothing is stored and the model is not called", async () => {
    const llm = scripted([]);
    const { send, turns } = await setup(llm);
    const five = ["a", "b", "c", "d", "e"].map((n) => ({ name: `${n}.png`, data: png(n) }));
    const cases: [unknown[], RegExp][] = [
      [[...five, { name: "f.png", data: png("f") }], /“f\.png” is image 6, and a message takes at most 5/],
      [[{ name: "notes.pdf", data: Buffer.from("%PDF-1.7").toString("base64") }], /“notes\.pdf” is not a png, jpeg, gif or webp image/],
      [[{ name: "huge.png", data: png("x", MAX_IMAGE_BYTES + 1) }], /“huge\.png” is 5\.0 MB, and the largest taken is 5 MB/],
    ];
    for (const [images, error] of cases) {
      const r = await send({ text: "Look", images });
      expect(r.status).toBe(400);
      expect(r.value.error).toMatch(error);
    }
    expect((await send({ text: "  " })).status).toBe(400);
    expect(llm.seen).toEqual([]);
    expect(await turns()).toEqual([]);
    // Five are taken.
    await expect((await setup(scripted([{ text: "ok" }]))).send({ text: "", images: five })).resolves.toMatchObject({ status: 200 });
  });

  it("an image whose text holds a secret never reaches the model and is not stored; the rest are sent and images_withheld names it", async () => {
    const llm = scripted([{ text: "One image." }]);
    const { send, get } = await setup(llm);
    const leaky = png(`tEXtComment\0${SECRET}`);
    const r = await send({ text: "Here", images: [{ name: "token.png", data: leaky }, { name: "ok.png", data: png("fine") }] });
    expect(r.value).toMatchObject({ outcome: "answered", reply: "One image.", images_withheld: ["token.png"] });
    expect(JSON.stringify(llm.seen)).not.toContain(leaky);
    expect(llm.seen[0]!.messages.at(-1)!.images).toEqual([{ media_type: "image/png", data: png("fine") }]);
    const t = await get(`/api/v1/chat/transcript?session_id=${r.value.session_id}`);
    expect(t.value.messages[0].images.map((i: { name: string }) => i.name)).toEqual(["ok.png"]);
  });

  it("a message whose only image is withheld calls no model and answers refused, reason images_withheld, naming it", async () => {
    const llm = scripted([]);
    const { send, turns } = await setup(llm);
    const r = await send({ text: "", images: [{ name: "key.png", data: png(SECRET) }] });
    expect(r.value).toMatchObject({ outcome: "refused", reason: "images_withheld", images_withheld: ["key.png"] });
    expect(llm.seen).toEqual([]);
    expect(await turns()).toEqual([expect.objectContaining({ status: "refused", reason: "images_withheld" })]);
  });

  it("the server reads a chat.send body of five 5 MB images (base64) and the text, not more", () => {
    expect(registryMaxBody(REGISTRY, "/api/v1/chat/send")).toBe(CHAT_SEND_MAX_BODY);
    expect(CHAT_SEND_MAX_BODY).toBeGreaterThan(5 * Math.ceil((MAX_IMAGE_BYTES * 4) / 3));
    expect(registryMaxBody(REGISTRY, "/api/v1/chat/transcript")).toBeUndefined();
  });
});

// ---- Streamed (design 04-chat-agent) ----

/** A provider that writes `pieces` to the request's text callback, waiting for `gate` after the first, and answers `text`. */
function streaming(pieces: string[], text: string, gate: Promise<void> = Promise.resolve()): LLMProvider & { returned: boolean } {
  const p = {
    returned: false,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      for (const [n, piece] of pieces.entries()) {
        req.onText?.(piece);
        if (n === 0) await gate;
      }
      p.returned = true;
      return { text, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } };
    },
  };
  return p;
}

/** Every event of a streamed answer, each line parsed. */
async function eventsOf(lines: AsyncIterable<string>): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for await (const line of lines) {
    expect(line.endsWith("\n")).toBe(true);
    out.push(JSON.parse(line));
  }
  return out;
}

const LONG = "The factory has three items blocked on you today, and two runs going: one implement and one review.";

describe("chat.send with stream: true", () => {
  it("answers newline-delimited events: text as it is written, then one done event carrying what chat.send answers", async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const head = LONG.slice(0, 80), tail = LONG.slice(80);
    const llm = streaming([head, tail], LONG, gate);
    const { post, turns } = await setup(llm);
    const r = await post({ text: "What needs me?", stream: true });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(r.headers).not.toHaveProperty("content-length");
    const it = r.stream![Symbol.asyncIterator]();
    // The first text arrives while the model is still writing: all but the held-back tail.
    const first = JSON.parse((await it.next()).value as string);
    expect(first).toEqual({ type: "text", text: head.slice(0, sendable(head, false)) });
    expect(first.text).not.toBe("");
    expect(llm.returned).toBe(false);
    open();
    const rest = await eventsOf({ [Symbol.asyncIterator]: () => it });
    const events = [first, ...rest];
    expect(events.filter((e) => e.type === "text").map((e) => e.text).join("")).toBe(LONG);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    const done = events.at(-1)!;
    expect(done).toEqual({ type: "done", answer: { turn_id: expect.stringMatching(/^ct_/), session_id: expect.stringMatching(/^cs_/), outcome: "answered", reply: LONG, cost_usd: 0, duration_ms: 0, timing: { model_calls: [{ start_ms: 0, ms: 0 }], reads: [{ name: "overview.brief", start_ms: 0, ms: 0 }], first_text_ms: 0 } } });
    const answer = done.answer as { turn_id: string; session_id: string };
    expect(await turns()).toEqual([expect.objectContaining({ turn_id: answer.turn_id, status: "answered", phase: null })]);
  });

  it("a turn that calls two tools streams two step events in order, each running then done, and the done answer lists both", async () => {
    const llm = scripted([
      { text: "", tool_calls: [{ id: "c1", name: "list_areas", arguments: "{}" }, { id: "c2", name: "list_areas", arguments: "{}" }] },
      { text: "Done reading." },
    ]);
    const { post } = await setup(llm);
    const r = await post({ text: "What is here?", stream: true });
    const events = await eventsOf(r.stream!);
    const steps = events.filter((e) => e.type === "step");
    expect(steps.map((e) => [e.id, e.state])).toEqual([["c1", "running"], ["c1", "done"], ["c2", "running"], ["c2", "done"]]);
    expect(steps.map((e) => e.label)).toEqual(["Reading the feature map", "Read the feature map", "Reading the feature map", "Read the feature map"]);
    expect(events.at(-1)!.type).toBe("done");
    const done = events.at(-1)! as { answer: { steps: { id: string; state: string }[] } };
    expect(done.answer.steps.map((s) => [s.id, s.state])).toEqual([["c1", "done"], ["c2", "done"]]);
  });

  it("scans the streamed text with a held-back tail: a secret split across pieces is never sent, the stream ends and done answers refused", async () => {
    // The final text is clean, so only the stream's own scan finds the secret.
    const llm = streaming(["Here it is: ", SECRET.slice(0, 20), SECRET.slice(20), " and more text after it."], "Nothing to see.");
    const { post, turns } = await setup(llm);
    const r = await post({ text: "Tell me.", stream: true });
    const events = await eventsOf(r.stream!);
    const sent = events.filter((e) => e.type === "text").map((e) => e.text).join("");
    expect(sent).not.toContain(SECRET.slice(0, 4));
    expect(JSON.stringify(events)).not.toContain(SECRET.slice(0, 20));
    expect(events.at(-1)).toEqual({ type: "done", answer: expect.objectContaining({ outcome: "refused", reason: "withheld" }) });
    expect(events.at(-1)!.answer).not.toHaveProperty("reply");
    expect(await turns()).toEqual([expect.objectContaining({ status: "refused", reason: "withheld" })]);
  });

  it("sends no part of a stored secret longer than the held-back tail before the scan sees it whole", async () => {
    // A 100-character stored value, no pattern rule matches it: only the known_secret rule's exact match finds it.
    const stored = "Zq7".repeat(33) + "Z";
    const pieces = ["Your stored token is ", ...Array.from({ length: 10 }, (_, n) => stored.slice(n * 10, n * 10 + 10)), " and that is all."];
    const { post } = await setup(streaming(pieces, "Nothing to see."), [stored]);
    const events = await eventsOf((await post({ text: "Tell me.", stream: true })).stream!);
    expect(JSON.stringify(events)).not.toContain(stored.slice(0, 8));
    expect(events.at(-1)).toEqual({ type: "done", answer: expect.objectContaining({ outcome: "refused", reason: "withheld" }) });
  });

  it("refuses before the stream starts as plain JSON: 503 with no model, 400 for a bad image or an empty message", async () => {
    const off = await setup(null);
    const r503 = await off.post({ text: "Hi", stream: true });
    expect(r503.status).toBe(503);
    expect(r503.stream).toBeUndefined();
    expect(r503.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(r503.body).error).toMatch(/no model/);
    const on = await setup(streaming([], "unused"));
    for (const body of [{ text: "  ", stream: true }, { text: "Look", images: [{ name: "notes.pdf", data: Buffer.from("%PDF-1.7").toString("base64") }], stream: true }]) {
      const r = await on.post(body);
      expect(r.status).toBe(400);
      expect(r.stream).toBeUndefined();
      expect(JSON.parse(r.body)).toHaveProperty("error");
    }
    expect(await on.turns()).toEqual([]);
  });

  it("a client that never reads the stream does not stop the turn: it ends answered and stores the whole reply", async () => {
    const llm = streaming([LONG.slice(0, 30), LONG.slice(30)], LONG);
    const { post, turns, get } = await setup(llm);
    await post({ text: "What needs me?", stream: true });
    for (let n = 0; n < 100 && (await turns())[0]?.status !== "answered"; n++) await new Promise((r) => setTimeout(r, 10));
    const [row] = await turns();
    expect(row).toMatchObject({ status: "answered" });
    const t = await get(`/api/v1/chat/transcript?session_id=${row!.session_id}`);
    expect(t.value.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([["user", "What needs me?"], ["assistant", LONG]]);
  });

  it("a client that disconnects before the reply ends stops the turn: its row ends failed, reason stopped, no message is stored, the spend row is kept", async () => {
    // The model writes its first piece, then waits for the request's signal, as the providers do, and throws on abort.
    let wrote = () => {};
    const writing = new Promise<void>((r) => (wrote = r));
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = {
      async complete(req) {
        seen.push(req);
        req.onText?.(LONG);
        wrote();
        await new Promise<void>((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true }));
        return { text: LONG, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } };
      },
    };
    const { post, turns, get, store } = await setup(llm);
    const r = await post({ text: "What needs me?", stream: true });
    const it = r.stream![Symbol.asyncIterator]();
    await writing;
    expect(seen[0]!.signal?.aborted).toBe(false);
    // The server's response closed unfinished: it stops reading, which aborts the run's signal at once.
    await it.return!();
    expect(seen[0]!.signal?.aborted).toBe(true);
    for (let n = 0; n < 100 && (await turns())[0]?.status === "running"; n++) await new Promise((res) => setTimeout(res, 10));
    const [row] = await turns();
    expect(row).toMatchObject({ status: "failed", reason: "stopped", phase: null });
    expect((await get(`/api/v1/chat/transcript?session_id=${row!.session_id}`)).value.messages).toEqual([]);
    expect((await store.listChatSpendBetween("2026-01-01", "2026-12-31")).map((s) => s.turn_id)).toEqual([row!.turn_id]);
    expect(seen).toHaveLength(1);
  });

  it("over HTTP, a response closed before it finished (the page's Stop) aborts the turn's signal; the row ends failed, reason stopped", async () => {
    let wrote = () => {};
    const writing = new Promise<void>((r) => (wrote = r));
    const llm: LLMProvider = {
      async complete(req) {
        req.onText?.(LONG);
        wrote();
        await new Promise<void>((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true }));
        return { text: LONG, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } };
      },
    };
    const { d, turns, store } = await setup(llm);
    const ui = await startUi(d, 0);
    try {
      const base = `http://127.0.0.1:${ui.port}`;
      const stop = new AbortController();
      const res = await fetch(`${base}/api/v1/chat/send`, {
        method: "POST", signal: stop.signal, body: JSON.stringify({ text: "What needs me?", stream: true }),
        headers: { "content-type": "application/json", origin: base, "x-csrf-token": d.pauses!.csrfToken },
      });
      expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      await writing;
      stop.abort();
      for (let n = 0; n < 200 && (await turns())[0]?.status !== "failed"; n++) await new Promise((r) => setTimeout(r, 10));
      const [row] = await turns();
      expect(row).toMatchObject({ status: "failed", reason: "stopped" });
      expect(await store.listChatMessages(row!.session_id)).toEqual([]);
    } finally {
      await ui.close();
    }
  });

  it("a drain waits for the running turn up to the drain timeout, then ends it failed (restarted) with the question stored and no reply", async () => {
    let wrote = () => {};
    const writing = new Promise<void>((r) => (wrote = r));
    const llm: LLMProvider = {
      async complete(req) {
        req.onText?.(LONG);
        wrote();
        await new Promise<void>((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true }));
        return { text: LONG, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 } };
      },
    };
    const { d, clock, turns, store } = await setup(llm);
    const ui = await startUi(d, 0);
    const base = `http://127.0.0.1:${ui.port}`;
    const res = await fetch(`${base}/api/v1/chat/send`, {
      method: "POST", body: JSON.stringify({ text: "What needs me?", stream: true }),
      headers: { "content-type": "application/json", origin: base, "x-csrf-token": d.pauses!.csrfToken },
    });
    await writing;
    let closed = false;
    const closing = ui.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).toBe(false);
    expect((await turns())[0]?.status).toBe("running");
    clock.advance(60_000);
    await closing;
    const done = (await res.text()).trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "done");
    expect(done.answer).toMatchObject({ outcome: "failed", reason: "restarted" });
    const [row] = await turns();
    expect(row).toMatchObject({ status: "failed", reason: "restarted" });
    expect((await store.listChatMessages(row!.session_id)).map((m) => [m.role, m.content])).toEqual([["user", "What needs me?"]]);
  });

  it("chat.send's description names the reason restarted and says a drained turn keeps the question", () => {
    const send = CHAT.find((x) => x.id === "chat.send")!;
    expect(send.description).toMatch(/reason restarted/);
    expect(send.description).toMatch(/keeps the question/);
  });

  it("a plain JSON send has no client signal: it runs to its end and stores its reply", async () => {
    const llm = scripted([{ text: "Plain." }]);
    const { send, turns, get } = await setup(llm);
    const r = await send({ text: "Hi" });
    expect(r.value).toMatchObject({ outcome: "answered", reply: "Plain." });
    // Its signal is the drain's alone: no client disconnect reaches it.
    expect(llm.seen[0]!.signal?.aborted).toBe(false);
    expect(await turns()).toEqual([expect.objectContaining({ status: "answered" })]);
    const t = await get(`/api/v1/chat/transcript?session_id=${r.value.session_id}`);
    expect(t.value.messages.map((m: { content: string }) => m.content)).toEqual(["Hi", "Plain."]);
  });

  it("chat.send's description says a streamed send stopped by a disconnect answers failed, reason stopped", () => {
    const send = CHAT.find((c) => c.id === "chat.send")!;
    expect(send.description).toMatch(/disconnects before the reply ends is stopped/);
    expect(send.description).toMatch(/outcome failed, reason stopped/);
  });

  it("without stream: true answers one JSON body, and the provider gets no text callback", async () => {
    const llm = scripted([{ text: "Plain." }]);
    const { post } = await setup(llm);
    for (const body of [{ text: "Hi" }, { text: "Hi", stream: false }]) {
      const r = await post(body);
      expect(r.stream).toBeUndefined();
      expect(JSON.parse(r.body)).toMatchObject({ outcome: "answered" });
    }
    expect(llm.seen.map((q) => "onText" in q)).toEqual([false, false]);
  });
});

describe("chat.send and the status digest (design 04-chat-agent)", () => {
  const digestOf = (req: LLMRequest) => req.messages.find((m) => m.tool_call_id === "digest")?.content;

  it("reads the digest as a status question is sent, so the first model call holds it with the time it was read; another question gets none", async () => {
    const llm = scripted([{ text: "All quiet." }, { text: "Hello." }]);
    const { send } = await setup(llm);
    const r = await send({ text: "hows it going" });
    expect(r.value).toMatchObject({ outcome: "answered", reply: "All quiet.", timing: { model_calls: [{ start_ms: 0, ms: 0 }], reads: [{ name: "overview.brief" }] } });
    expect(JSON.parse(digestOf(llm.seen[0]!)!)).toMatchObject({ id: "overview.brief", read_at: localWithOffset("2026-11-26T09:00:00.000Z"), result: { needs_you: { tasks_page_count: 0 }, merged_today: { total: 0 } } });
    expect((await send({ text: "What can you do?" })).value.timing.reads).toEqual([]);
    expect(digestOf(llm.seen[1]!)).toBeUndefined();
  });

  it("a question that names a setting is sent with that setting's stored value and changes", async () => {
    const llm = scripted([{ text: "It is unset." }]);
    const { send, d } = await setup(llm);
    Object.assign(d.settings!, { base: { file: {}, layers: { defaults: {}, projects: {} } } });
    const r = await send({ text: "What did I decide about review_time and when?" });
    expect(r.value.timing.reads).toMatchObject([{ name: "settings.history" }]);
    expect(JSON.parse(digestOf(llm.seen[0]!)!)).toMatchObject({ id: "settings.history", input: { key: "review_time" }, result: { setting: { value: expect.stringContaining("09:00") as string }, history: [] } });
  });

  it("a failed digest read never fails the turn: the model is called without it", async () => {
    const llm = scripted([{ text: "I could not read it." }]);
    const { send, store } = await setup(llm);
    store.listMergeEvaluations = async () => { throw new Error("store is down"); };
    const r = await send({ text: "How's it going?" });
    expect(r.value).toMatchObject({ outcome: "answered", reply: "I could not read it." });
    expect(llm.seen[0]!.messages).toEqual([{ role: "user", content: "How's it going?" }]);
  });

  it("a failed turn says where its time went too", async () => {
    const { send } = await setup(scripted([{ text: "", stop_reason: "error" }]));
    expect((await send({ text: "Hi" })).value).toMatchObject({ outcome: "failed", timing: { model_calls: [{ start_ms: 0, ms: 0 }], reads: [] } });
  });
});

describe("chat.send to the coordinator (design 05-coordinator)", () => {
  const answerPost = (d: Awaited<ReturnType<typeof setup>>["d"], body: unknown) =>
    respond(d, { method: "POST", url: "/api/v1/coordinator/answer", host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: d.pauses!.csrfToken, body: JSON.stringify(body) });

  it("stores the message in the Factory thread and calls no Ask model, with the target or with the address in that thread", async () => {
    const llm = scripted([]);
    const { send, store } = await setup(llm);
    const a = await send({ target: "coordinator", text: "approve the safe plans" });
    const b = await send({ session_id: "cs_factory", text: "Coordinator, approve the safe plans" });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.value).toMatchObject({ session_id: "cs_factory", outcome: "answered" });
    expect((await store.listChatMessages("cs_factory")).map((m) => [m.role, m.content])).toEqual([
      ["user", "approve the safe plans"], ["user", "Coordinator, approve the safe plans"],
    ]);
    expect(llm.seen).toEqual([]);
  });

  it("refuses an unaddressed message in the Factory thread and a message with a secret", async () => {
    const { send, store } = await setup(scripted([]));
    expect((await send({ session_id: "cs_factory", text: "hello" })).status).toBe(400);
    expect((await send({ target: "coordinator", text: `key ${SECRET}` })).status).toBe(400);
    expect(await store.listChatMessages("cs_factory")).toEqual([]);
  });

  it("answers a question only by the owner's click on one of its options, which the coordinator then reads", async () => {
    const { d, store } = await setup(null);
    await store.appendChatMessages("cs_factory", [{ seq: 0, role: "assistant", content: "[question q_1] Merge both? || Yes || No" }]);
    expect((await answerPost(d, { question: "q_1", option: "Maybe" })).status).toBe(400);
    expect((await answerPost(d, { question: "q_9", option: "Yes" })).status).toBe(404);
    expect((await answerPost(d, { question: "q_1", option: "Yes" })).status).toBe(200);
    expect((await answerPost(d, { question: "q_1", option: "Yes" })).status).toBe(404);
    expect((await store.listChatMessages("cs_factory")).map((m) => m.content)).toContain("[answer q_1] Yes");
  });
});
