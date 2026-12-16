// A chat session carries a passport (design 04-chat-agent): each turn's broker calls go through PassportToolBroker
// under a passport keyed by the chat session (`chat:<session id>`), naming no item and no branch, narrowed to the
// read-only tools the chat serves. A tool outside them stays refused. Identity is real (an in-memory SQLite
// database and a fixed key); the chat's tools and the model are fakes, no live model call.

import { describe, expect, it } from "vitest";
import { CHAT_TURN_TOKEN_BUDGET } from "../src/core/chat-agent.js";
import { ChatToolBroker, type ChatTool, chatCallContext } from "../src/core/chat-agent-tools.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PassportToolBroker, chatPassportGuard } from "../src/impl/broker/passport-broker.js";
import type { LLMProvider, LLMResponse } from "../src/shared/llm-provider.js";
import { STORE_BRANCH, type ToolBroker } from "../src/shared/tool-broker.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { RunPassports } from "../src/worker/passports/run-passports.js";
import { passportIdentity } from "./helpers/fakes/runner.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const HOST = "127.0.0.1:4310";

/** A read-only chat tool that answers `ok` and counts its calls. */
function tool(name: string): ChatTool & { calls: number } {
  const t = {
    name, description: name, input_schema: { type: "object" }, read_only: true as const, calls: 0,
    call: async () => {
      t.calls++;
      return { ok: true as const, content: "ok" };
    },
  };
  return t;
}

async function guarded() {
  const { identity, audit, db } = await passportIdentity();
  const passports = new RunPassports(identity);
  const areas = tool("list_areas");
  const served = new ChatToolBroker([areas, tool("get_feature")]);
  const guard = chatPassportGuard({ checker: identity, passports, project: async () => "acme/app" });
  const minted = async () => (await db.all("SELECT id, restrictions FROM identity_passports WHERE kind = 'run' ORDER BY rowid")).map((r) => ({ id: String(r.id), r: JSON.parse(String(r.restrictions)) as Record<string, string[]> }));
  return { guard, served, areas, audit, minted, passports };
}

describe("the chat session's passport", () => {
  it("is keyed by the chat session, names no item and no branch, and is narrowed to the read-only tools served", async () => {
    const g = await guarded();
    const ctx = chatCallContext("s1");
    const turn = await g.guard(ctx.run_id, g.served);
    expect(turn.broker).toBeInstanceOf(PassportToolBroker);
    const [p] = await g.minted();
    expect(p!.r).toMatchObject({ actions: ["use_tool"], projects: ["acme/app"], runs: ["chat:s1"], audience: ["tool-broker"] });
    expect([...p!.r.tools!].sort()).toEqual(["get_feature", "list_areas"]);
    expect(p!.r).not.toHaveProperty("items");
    expect(p!.r).not.toHaveProperty("branches");

    expect(await turn.broker.call(ctx, "list_areas", {})).toMatchObject({ ok: true });
    expect(g.areas.calls).toBe(1);
    expect(await g.audit()).toContainEqual(expect.objectContaining({ passport_id: p!.id, action: "use_tool", decision: "allow" }));
  });

  it("refuses a tool that is not read-only, before the chat's broker sees it, and audits it", async () => {
    const g = await guarded();
    const ctx = chatCallContext("s1");
    const turn = await g.guard(ctx.run_id, g.served);
    const r = await turn.broker.call(ctx, STORE_BRANCH, { branch: "factory/x" });
    expect(r).toMatchObject({ ok: false, error_code: "passport_denied" });
    const [p] = await g.minted();
    expect(await g.audit()).toContainEqual(expect.objectContaining({ passport_id: p!.id, decision: "deny", reason: expect.stringContaining("tools") }));
  });

  it("is refused for another chat session's calls, and after the turn ends", async () => {
    const g = await guarded();
    const turn = await g.guard(chatCallContext("s1").run_id, g.served);
    expect(await turn.broker.call(chatCallContext("s2"), "list_areas", {})).toMatchObject({ ok: false, error_code: "passport_missing" });
    turn.end();
    expect(await turn.broker.call(chatCallContext("s1"), "list_areas", {})).toMatchObject({ ok: false, error_code: "passport_missing" });
    expect(g.areas.calls).toBe(0);
    expect(await g.audit()).toContainEqual(expect.objectContaining({ passport_id: "none", principal: "unknown", decision: "deny", reason: "passport_missing" }));
  });

  it("a turn that ends drops only its own passport: a concurrent turn of the session keeps its", async () => {
    const g = await guarded();
    const ctx = chatCallContext("s1");
    const first = await g.guard(ctx.run_id, g.served);
    const second = await g.guard(ctx.run_id, g.served);
    first.end();
    expect(await second.broker.call(ctx, "list_areas", {})).toMatchObject({ ok: true });
  });

  it("the later turn ending first leaves the earlier turn's passport in place", async () => {
    const g = await guarded();
    const ctx = chatCallContext("s1");
    const first = await g.guard(ctx.run_id, g.served);
    const second = await g.guard(ctx.run_id, g.served);
    second.end();
    expect(await first.broker.call(ctx, "list_areas", {})).toMatchObject({ ok: true });
    first.end();
    expect(await first.broker.call(ctx, "list_areas", {})).toMatchObject({ ok: false, error_code: "passport_missing" });
  });
});

describe("chat.send and chat.continue", () => {
  /** The dashboard's API over a scripted model and a recording `chat_passport`. */
  async function api(steps: Partial<LLMResponse>[]) {
    const clock = new FakeClock("2026-11-26T09:00:00.000Z");
    const { store } = await newStore(clock);
    let n = 0;
    const llm: LLMProvider = { complete: async () => ({ stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, text: "", ...steps[n++] }) };
    const seen: { run: string; calls: string[]; ended: boolean }[] = [];
    const chat_passport = async (run: string, inner: ToolBroker) => {
      const turn = { run, calls: [] as string[], ended: false };
      seen.push(turn);
      const broker: ToolBroker = {
        listTools: (grants) => inner.listTools(grants), allTools: () => inner.allTools(),
        call: async (ctx, name, args) => {
          turn.calls.push(`${ctx.run_id} ${name}`);
          return inner.call(ctx, name, args);
        },
      };
      return { broker, end: () => void (turn.ended = true) };
    };
    const pauses: UiPauses = { principal: async () => "local:owner@example.com" as UserId, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
    const settings = { ask: { llm, log: silent }, chat_passport } as unknown as UiSettings;
    const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings };
    const post = async (path: string, body: unknown) => JSON.parse((await respond(d, {
      method: "POST", url: `/api/v1/chat/${path}`, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify(body),
    })).body) as { session_id: string; turn_id: string; outcome: string; reason?: string };
    return { post, seen };
  }
  const listAreas = (id: string): Partial<LLMResponse> => ({ text: "", tool_calls: [{ id, name: "list_areas", arguments: "{}" }] });

  it("runs the turn's tool calls through the chat session's guarded broker and ends its passport", async () => {
    const { post, seen } = await api([listAreas("c1"), { text: "Done." }]);
    const value = await post("send", { text: "Areas?" });
    expect(value.outcome).toBe("answered");
    expect(seen).toEqual([{ run: `chat:${value.session_id}`, calls: [`chat:${value.session_id} list_areas`], ended: true }]);
  });

  it("a continued turn's tool calls carry a passport of the same chat session", async () => {
    const { post, seen } = await api([...[{ ...listAreas("c0"), usage: { input_tokens: CHAT_TURN_TOKEN_BUDGET, output_tokens: 0, cost_usd: 0 } }, listAreas("c1")], { text: "Done." }]);
    const sent = await post("send", { text: "Areas?" });
    expect(sent.reason).toBe("too_many_steps");
    const value = await post("continue", { turn_id: sent.turn_id });
    expect(value.outcome).toBe("answered");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ run: `chat:${sent.session_id}`, calls: [`chat:${sent.session_id} list_areas`], ended: true });
  });
});
