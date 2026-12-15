// A plan answer in the chat (design 04-chat-agent, 2026-12-14): items.plan answers the item's problem, its decisions with
// their defaults and whether it waits for the owner; the turn that reads it carries the item's card only when it waits.
// Through respond() with a SQLite store in memory and a scripted model; no live model call.

import { describe, expect, it } from "vitest";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import type { LLMProvider, LLMResponse } from "../src/shared/llm-provider.js";
import type { Run, UserId, WorkItem, WorkItemPatch } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type PauseDeps, respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { cleanScanner, issueRef, silent, triageSpec } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

const HOST = "127.0.0.1:4310";
const TOKEN = newCsrfToken();
const OWNER = "local:owner@example.com" as UserId;
const usage = { input_tokens: 1, output_tokens: 1, cost_usd: null };
const SPEC = {
  ...triageSpec, problem: "The chat leaves out the decisions.",
  decision_items: [
    { question: "Which schedules get the reads?", default: "all of them", reason: "r1" },
    { question: "What happens without broker tools?", reason: "r2" },
  ],
};

async function setup() {
  const { store, clock } = await newStore();
  await store.claimOwner(OWNER);
  const system = { kind: "system" as const, id: "system:test" };
  const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: PauseDeps = {
    store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock), pauses,
    commands: { actor: OWNER, source: "environment", token: TOKEN, allowed: async () => ({ allow: true }) },
  };
  const specRuns = new Set<string>();
  const real = store.listRuns.bind(store);
  store.listRuns = async (id) => {
    const runs = await real(id);
    return specRuns.has(id) ? [...runs, { kind: "triage", outcome: { status: "succeeded", data: { spec: SPEC } }, acknowledged_at: "2026-12-14T00:00:00Z" } as unknown as Run] : runs;
  };
  let n = 200;
  const item = async (patch: WorkItemPatch, enqueue?: { kind: "implement"; idempotency_key: string }): Promise<WorkItem> => {
    const { item: it } = await store.createWorkItem({ source: issueRef(++n), requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [], title: "T" }, system);
    const r = await store.transition({ id: it.id, expected_version: it.version, actor: system, reason: "setup", patch: { tier: 2, ...patch }, ...(enqueue ? { enqueue } : {}) });
    if (!r.ok) throw new Error("setup");
    specRuns.add(r.item.id);
    return r.item;
  };
  const plan = async (id: string) => JSON.parse((await respond(d, { method: "GET", url: `/api/v1/items/${id}/plan`, host: HOST })).body);
  const ask = async (id: string) => {
    const steps: LLMResponse[] = [
      { text: "", tool_calls: [{ id: "c0", name: "call_feature", arguments: JSON.stringify({ id: "items.plan", input: { id } }) }], stop_reason: "end", usage },
      { text: "", tool_calls: [{ id: "c1", name: "show_cards", arguments: JSON.stringify({ ids: [id] }) }], stop_reason: "end", usage },
      { text: "1. Which schedules? Default: all of them.", stop_reason: "end", usage },
    ];
    let at = 0;
    const llm: LLMProvider = { async complete() { return steps[at++]!; } };
    d.settings = { ask: { llm, log: silent }, resolveProject: async () => null, repo: { owner: "o", name: "r" } } as unknown as NonNullable<PauseDeps["settings"]>;
    const r = await respond(d, { method: "POST", url: "/api/v1/chat/send", host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify({ text: "Show the plan." }) });
    return JSON.parse(r.body) as { outcome: string; items?: { cards: { id: string }[] } };
  };
  return { item, plan, ask };
}

describe("the chat's plan answer", () => {
  it("names each decision with its default (null when it has none) and the problem, for an item waiting for approval", async () => {
    const h = await setup();
    const it = await h.item({ stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    expect(await h.plan(it.id)).toMatchObject({
      problem: SPEC.problem, waiting: true,
      decisions: [{ question: "Which schedules get the reads?", default: "all of them" }, { question: "What happens without broker tools?", default: null }],
    });
  });

  it("carries the item's card when the item waits for the owner", async () => {
    const h = await setup();
    const it = await h.item({ stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    const r = await h.ask(it.id);
    expect(r.outcome).toBe("answered");
    expect(r.items!.cards.map((c) => c.id)).toEqual([it.id]);
  });

  it("carries no card for an item that does not wait for the owner", async () => {
    const h = await setup();
    const it = await h.item({ stage: "RUNNING" }, { kind: "implement", idempotency_key: "run-plan" });
    expect((await h.plan(it.id)).waiting).toBe(false);
    expect((await h.ask(it.id)).items).toBeUndefined();
  });

  it("tells the model to answer a plan with its problem, then each decision with its default, and names no button", () => {
    const line = CHAT_SYSTEM.split("\n").find((l) => l.includes("answer from items.plan:"));
    expect(line).toMatch(/problem/);
    expect(line).toMatch(/each decision/);
    expect(line).toMatch(/default/);
    expect(line).not.toMatch(/Approve|Change/);
  });
});
