// The chat turn keeps the items its cards show (design 04-chat-agent, 2026-12-12): chat.send answers a card for each
// item its items.list read returned that needs the owner (up to 8, read order), not for the items the reply names, and
// stores their ids with an answered turn; a refused or failed turn stores none. Through respond() with a SQLite store
// in memory and a scripted model; no live model call.

import { describe, expect, it } from "vitest";
import { itemCards } from "../src/api/capabilities/chat.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import type { LLMProvider, LLMResponse } from "../src/shared/llm-provider.js";
import type { UserId, WorkItem, WorkItemPatch } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type PauseDeps, respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { cleanScanner, issueRef, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

const HOST = "127.0.0.1:4310";
const TOKEN = newCsrfToken();
const OWNER = "local:owner@example.com" as UserId;
const SPEC_PENDING: WorkItemPatch = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };
const usage = { input_tokens: 1, output_tokens: 1, cost_usd: null };

async function setup() {
  const { store, clock } = await newStore();
  await store.claimOwner(OWNER);
  const system = { kind: "system" as const, id: "system:test" };
  const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: PauseDeps = {
    store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock), pauses,
    commands: { actor: OWNER, source: "environment", token: TOKEN, allowed: async () => ({ allow: true }) },
  };
  let n = 100;
  const spec = async (title: string): Promise<WorkItem> => {
    const { item } = await store.createWorkItem({ source: issueRef(++n), requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [], title }, system);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { tier: 2, ...SPEC_PENDING } });
    if (!r.ok) throw new Error("setup");
    return r.item;
  };
  const running = async (title: string): Promise<WorkItem> => {
    const { item } = await store.createWorkItem({ source: issueRef(++n), requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [], title }, system);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { tier: 2, stage: "RUNNING" }, enqueue: { kind: "implement", idempotency_key: `run-${n}` } });
    if (!r.ok) throw new Error("setup");
    return r.item;
  };
  /** The model reads items.list, then answers `reply`; or `fail` throws at the answer. */
  const ask = async (reply: string, fail = false) => {
    const steps: LLMResponse[] = [
      { text: "", tool_calls: [{ id: "c0", name: "call_feature", arguments: JSON.stringify({ id: "items.list", input: {} }) }], stop_reason: "end", usage },
      { text: reply, stop_reason: "end", usage },
    ];
    let at = 0;
    const llm: LLMProvider = { async complete() { if (fail && at === 1) throw new Error("model down"); return steps[at++]!; } };
    d.settings = { ask: { llm, log: silent }, resolveProject: async () => null, repo: { owner: "o", name: "r" } } as unknown as NonNullable<PauseDeps["settings"]>;
    const r = await respond(d, { method: "POST", url: "/api/v1/chat/send", host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify({ text: "Tell me about the items." }) });
    return JSON.parse(r.body) as { turn_id: string; session_id: string; outcome: string; items?: { cards: { id: string; title: string; why: { reason_code: string } }[]; bulk?: { rows: { id: string }[] } } };
  };
  const turns = async () => JSON.parse((await respond(d, { method: "GET", url: "/api/v1/chat/turns", host: HOST })).body).turns as { turn_id: string; status: string; item_ids: string[] | null }[];
  const transcript = async (session_id: string) => JSON.parse((await respond(d, { method: "GET", url: `/api/v1/chat/transcript?session_id=${session_id}`, host: HOST })).body).messages as { role: string; items?: { cards: { id: string }[] } }[];
  return { store, spec, running, ask, turns, transcript };
}

describe("the items a chat turn answers and keeps", () => {
  it("answers a card for each item the turn read that needs the owner, named by the reply or not, and keeps their ids", async () => {
    const h = await setup();
    const [a, b] = [await h.spec("Add a chat panel"), await h.spec("Export the spend table")];
    await h.running("Building now");
    const r = await h.ask("Two things need you.");
    expect(r.outcome).toBe("answered");
    expect(r.items!.cards.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
    expect(r.items!.cards[0]).toMatchObject({ title: expect.any(String), why: { reason_code: expect.any(String) } });
    // The turn is reopened with the same ids.
    expect((await h.turns()).find((t) => t.turn_id === r.turn_id)!.item_ids!.sort()).toEqual([a.id, b.id].sort());
  });

  it("chat.transcript gives the reply of that turn its cards again, rebuilt from the stored ids, and no other message", async () => {
    const h = await setup();
    const [a, b] = [await h.spec("Add a chat panel"), await h.spec("Export the spend table")];
    const r = await h.ask("Two things need you.");
    const messages = await h.transcript(r.session_id);
    const withItems = messages.filter((m) => m.items !== undefined);
    expect(withItems.map((m) => m.role)).toEqual(["assistant"]);
    expect(withItems[0]!.items!.cards.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("answers no items, and keeps no ids, when the turn read none that needs the owner", async () => {
    const h = await setup();
    await h.running("Building now");
    const r = await h.ask("Nothing needs you.");
    expect(r.items).toBeUndefined();
    expect((await h.turns())[0]!.item_ids).toBeNull();
  });

  it("gives at most 8 items a card, and keeps those ids", async () => {
    const h = await setup();
    for (let i = 0; i < 10; i++) await h.spec(`Plan number ${i}`);
    const r = await h.ask("Ten things need you.");
    expect(r.items!.cards).toHaveLength(8);
    expect((await h.turns())[0]!.item_ids).toHaveLength(8);
  });

  it("stores no ids for a failed turn", async () => {
    const h = await setup();
    await h.spec("A plan");
    const r = await h.ask("never sent", true);
    expect(r.outcome).toBe("failed");
    expect(r.items).toBeUndefined();
    expect((await h.turns())[0]).toMatchObject({ status: "failed", item_ids: null });
  });

  it("ignores the item ids on a turn that is not answered, at the store", async () => {
    const { store } = await newStore();
    await store.startChatTurn("ct_a", "cs_a");
    await store.finishChatTurn("ct_a", "refused", "withheld", undefined, ["wi_x"]);
    await store.startChatTurn("ct_b", "cs_b");
    await store.finishChatTurn("ct_b", "answered", null, undefined, ["wi_x"]);
    const rows = await store.listChatTurns(10);
    expect(rows.find((t) => t.turn_id === "ct_a")!.item_ids).toBeNull();
    expect(rows.find((t) => t.turn_id === "ct_b")!.item_ids).toEqual(["wi_x"]);
  });

  it("builds cards from the items read that need the owner, not from the reply", async () => {
    const read = Array.from({ length: 10 }, (_, i) => ({ id: `wi_${i}`, title: `Item ${i}`, merge: false, needs: i !== 0 }));
    const seen: string[] = [];
    await itemCards(read, async (id) => (seen.push(id), { status: 404 }));
    expect(seen).toEqual(read.slice(1, 9).map((r) => r.id));
  });

  it("tells the model to count the items with a card in one short sentence and to name an item only when it has none", () => {
    expect(CHAT_SYSTEM).toMatch(/Items that get a card are counted in one short sentence and not named/);
    expect(CHAT_SYSTEM).toMatch(/named by its title and short id[^.]*only when it has no card/);
    expect(CHAT_SYSTEM).not.toMatch(/Name each item by its title/);
  });
});
