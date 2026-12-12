// The chat's four live reads (design 04-chat-agent, call_feature): settings.history, items.plan, items.merged and a
// one-read chat turn. Capabilities are called in process with a fake store; no live model.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { ChatToolBroker, callFeatureTool, featureMapTools } from "../src/core/chat-agent-tools.js";
import { readFeatureMap } from "../src/api/feature-map.js";
import { whenText } from "../src/shared/plain-words.js";
import { trimResult } from "../src/core/trim-result.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";

const clock = new FakeClock("2026-12-12T12:00:00.000Z");
const scanner = new PatternEgressScanner(async () => []);
const iso = (minutesAgo: number) => new Date(clock.now().getTime() - minutesAgo * 60_000).toISOString();
const item = (id: string, over: Record<string, unknown>) => ({ id, title: `Title ${id}`, stage: "CLOSED", close_reason: "completed", merge_sha: null, done_criteria: null, allowed_paths: [], updated_at: iso(0), ...over });
const ITEMS = [
  item("wi_old", { merge_sha: "aaa", updated_at: iso(3) }),
  item("wi_a", { merge_sha: "bbb", updated_at: iso(90) }),
  item("wi_b", { merge_sha: "ccc", updated_at: iso(10) }),
  item("wi_nomerge", { updated_at: iso(5) }),
  item("wi_abandoned", { close_reason: "abandoned", merge_sha: "ddd", updated_at: iso(5) }),
  item("wi_plan", { stage: "IMPLEMENTING", close_reason: null, done_criteria: ["It works"], allowed_paths: ["src/a.ts"], updated_at: iso(1) }),
];
// The merge records. wi_old's item was touched after its merge, so its updated_at (below) is inside a window its merge is not.
const MERGED_AT: Record<string, string> = { wi_old: iso(300), wi_a: iso(90), wi_b: iso(10) };
const CHANGES = [
  { seq: 3, key: "auto_merge_max_tier", project: "", old_value: "3", new_value: "2", actor: "local:owner", at: iso(5) },
  { seq: 2, key: "other.key", project: "", old_value: null, new_value: "x", actor: "local:owner", at: iso(50) },
  { seq: 1, key: "auto_merge_max_tier", project: "", old_value: null, new_value: "3", actor: "local:owner", at: iso(500) },
];
const store = {
  getWorkItem: async (id: string) => ITEMS.find((i) => i.id === id) ?? null,
  listWorkItemsWhere: async (f: { stage?: string; updated_since?: string; exclude_closed?: boolean; limit?: number }) => ITEMS.filter((i) => (f.exclude_closed === true ? i.stage !== "CLOSED" : i.stage === f.stage) && (f.updated_since === undefined || i.updated_at >= f.updated_since)).slice(0, f.limit),
  countWorkItemsWhere: async (f: { exclude_closed?: boolean }) => ITEMS.filter((i) => f.exclude_closed !== true || i.stage !== "CLOSED").length,
  listMergeEvaluations: async (since: string) => ITEMS.filter((i) => MERGED_AT[i.id] !== undefined && MERGED_AT[i.id]! >= since)
    .sort((a, b) => MERGED_AT[a.id]!.localeCompare(MERGED_AT[b.id]!)).map((i) => ({ work_item_id: i.id, title: i.title, merge_sha: i.merge_sha, merged_at: MERGED_AT[i.id] })),
  listSettingChanges: async (limit: number) => CHANGES.slice(0, limit),
};
const d = { clock, store, scanner } as unknown as ServerDeps;
const call = (id: string, input: unknown) => callCapability(REGISTRY, d, id, input, new Withholder(scanner));

describe("items.plans", () => {
  it("answers 100 open items, titles cut and grouped by project, inside the chat's result size", async () => {
    const saved = ITEMS.length;
    for (let n = 0; n < 100; n++) {
      ITEMS.push(item(`wi_ab${String(n).padStart(6, "0")}`, {
        stage: "IMPLEMENTING", close_reason: null, project: n % 2 === 0 ? "github:github.com:A" : "", blocked_on: n % 3 === 0 ? "human" : "dependency",
        title: `A long title for the open item number ${n} that runs well past forty characters`,
        problem: `Chat cannot say what the queue changes in item ${n}. A second sentence follows.`,
        parent_id: n < 10 ? "wi_cd000001" : null, phase: n < 10 ? n + 1 : null,
      }));
    }
    try {
      const r = await call("items.plans", {});
      expect(r.status).toBe(200);
      const v = r.value as { total: number; projects: Record<string, { id: string; title: string; summary: string; blocked_on: string; parent?: string; phase?: number }[]> };
      const rows = Object.values(v.projects).flat().filter((x) => x.id.startsWith("ab"));
      expect(rows).toHaveLength(100);
      expect(v.total).toBeGreaterThanOrEqual(100);
      expect(Object.keys(v.projects)).toEqual(expect.arrayContaining(["github:github.com:A", "(none)"]));
      expect(rows.every((x) => x.title.length <= 40 && x.summary.length <= 30)).toBe(true);
      const phases = rows.filter((x) => x.phase !== undefined);
      expect(phases).toHaveLength(10);
      expect(phases.every((x) => x.parent === "cd000001")).toBe(true);
      expect(rows.filter((x) => x.phase === undefined).every((x) => !("parent" in x))).toBe(true);
      const group = v.projects["(none)"]!;
      expect(group[0]!.blocked_on).toBe("human");
      const cutResult = trimResult({}, v) as { result: unknown; trimmed?: unknown };
      expect(cutResult).not.toBeNull();
      expect(cutResult.trimmed).toBeUndefined();
      expect(cutResult.result).toEqual(v);
    } finally {
      ITEMS.length = saved;
    }
  });

  it("counts every open item in total when there are more than it lists, and says how many it listed", async () => {
    const saved = ITEMS.length;
    for (let n = 0; n < 210; n++) ITEMS.push(item(`wi_ef${String(n).padStart(6, "0")}`, { stage: "QUEUED", close_reason: null, blocked_on: null, parent_id: null, phase: null }));
    try {
      const v = (await call("items.plans", {})).value as { total: number; listed: number; projects: Record<string, unknown[]> };
      const open = ITEMS.filter((i) => i.stage !== "CLOSED").length;
      expect(v.total).toBe(open);
      expect(v.listed).toBe(Object.values(v.projects).flat().length);
      expect(v.listed).toBeLessThan(v.total);
    } finally {
      ITEMS.length = saved;
    }
  });
});

describe("settings.history", () => {
  it("is a registered read and lists the changes newest first", async () => {
    expect(REGISTRY.capabilities.find((c) => c.id === "settings.history")?.method).toBe("GET");
    const r = await call("settings.history", {});
    expect(r.status).toBe(200);
    expect((r.value as { history: { seq: number }[] }).history.map((h) => h.seq)).toEqual([3, 2, 1]);
  });
  it("filters on key", async () => {
    const r = await call("settings.history", { key: "auto_merge_max_tier" });
    const h = (r.value as { history: { seq: number; old_value: string | null; new_value: string | null }[] }).history;
    expect(h.map((x) => x.seq)).toEqual([3, 1]);
    expect([h[0]!.old_value, h[0]!.new_value]).toEqual(["3", "2"]);
  });
});

describe("settings.history of one key (what did I decide about it)", () => {
  const overrides = [{ key: "auto_merge_max_tier", project: "", value: 2, updated_at: iso(5), updated_by: "local:owner" }];
  const settings = { repo: { owner: "o", name: "r" }, resolveProject: async () => null, base: { file: { auto_merge_max_tier: 0 }, layers: { defaults: {}, projects: {} } } };
  const answer = async (stored: unknown[]) => {
    const kinds = { listSettingOverrides: async () => stored, getFactorySetting: async () => null, listLearnedSettings: async () => [], listFactorySettings: async () => [] };
    const deps = { ...d, settings, store: { ...store, ...kinds } } as unknown as ServerDeps;
    const r = await callCapability(REGISTRY, deps, "settings.history", { key: "auto_merge_max_tier" }, new Withholder(scanner));
    return (r.value as { setting: { says: string; value: string } }).setting;
  };
  it("says the stored value with who set it and when, not the config file's value", async () => {
    const s = await answer(overrides);
    expect(s.value).toBe("2");
    expect(s.says).toMatch(/^auto_merge_max_tier is 2 now, set by the owner .*5 minutes ago.* \(3 before\)\. 2 changes recorded\.$/);
  });
  it("a setting whose changes were taken back says the file's value is in force, and does not claim it was never changed", async () => {
    const s = await answer([]);
    expect(s.says).toContain("auto_merge_max_tier is 0 now, from the factory's config file; no change made in Settings is in force now");
  });
});

describe("items.plan", () => {
  it("answers id, title, done-when lines, allowed paths and updated_at", async () => {
    const r = await call("items.plan", { id: "wi_plan" });
    expect(r.status).toBe(200);
    expect(r.value).toEqual({ id: "wi_plan", title: "Title wi_plan", done_criteria: ["It works"], allowed_paths: ["src/a.ts"], updated_at: iso(1) });
  });
  it("answers 404 for an unknown item", async () => {
    expect((await call("items.plan", { id: "wi_nope" })).status).toBe(404);
  });
});

describe("items.merged", () => {
  const ids = (v: unknown) => (v as { items: { id: string }[] }).items.map((i) => i.id);
  it("lists the merges of the last 2 hours by default, by merge time: one touched again since its merge is not in it", async () => {
    const r = await call("items.merged", {});
    expect(r.status).toBe(200);
    expect(ids(r.value)).toEqual(["wi_b", "wi_a"]);
    expect((r.value as { items: Record<string, unknown>[] }).items[0]).toEqual({ id: "wi_b", title: "Title wi_b", merge_sha: "ccc", closed_at: iso(10), merged: whenText(iso(10), clock.now()) });
    expect(r.value).toMatchObject({ total: 2, hours: 2, since: whenText(iso(120), clock.now()), says: `2 items merged in the last 2 hours, since ${whenText(iso(120), clock.now()).replace(/ \(.*/, "")}.` });
  });
  it("takes a hours window", async () => {
    expect(ids((await call("items.merged", { hours: 1 })).value)).toEqual(["wi_b"]);
    expect(ids((await call("items.merged", { hours: 24 })).value)).toEqual(["wi_b", "wi_a", "wi_old"]);
    expect((await call("items.merged", { hours: 0.1 })).value).toMatchObject({ total: 0, says: expect.stringMatching(/^No item merged in the last 6 minutes, since /) });
  });
  it("a list cut to a tool result's size still says the whole window's total", async () => {
    const saved = ITEMS.length;
    for (let n = 0; n < 30; n++) (ITEMS.push(item(`wi_m${n}`, { merge_sha: "eee" })), (MERGED_AT[`wi_m${n}`] = iso(20)));
    try {
      const cut = trimResult({}, (await call("items.merged", {})).value) as { result: { total: number; says: string; items: unknown[] }; trimmed: unknown };
      expect(cut.result).toMatchObject({ total: 32, says: expect.stringContaining("32 items merged") });
      expect(cut.trimmed).toEqual([{ field: "items", shown: cut.result.items.length, total: 32 }]);
    } finally {
      ITEMS.length = saved;
    }
  });
});

describe("a chat turn with one read call", () => {
  it("answers from the read and does not end in too_many_steps", async () => {
    const seen: LLMRequest[] = [];
    const steps: Partial<LLMResponse>[] = [
      { tool_calls: [{ id: "c1", name: "call_feature", arguments: JSON.stringify({ id: "items.merged", input: {} }) }] },
      { text: "2 merged: wi_b and wi_a." },
    ];
    const llm: LLMProvider = { async complete(req) { seen.push(req); return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...steps[seen.length - 1] }; } };
    const memory = (): ChatDeps["store"] => ({ listChatMessages: async () => [], appendChatMessages: async () => true, recordChatSpend: async () => true });
    const caller = (id: string, input: unknown) => callCapability(REGISTRY, d, id, input, new Withholder(scanner));
    const tools = [...featureMapTools((p) => readFeatureMap(REGISTRY, p)), callFeatureTool(caller)];
    const r = await chatTurn({ store: memory(), llm, broker: new ChatToolBroker(tools), scanner, clock, newTurnId: () => "ct_1" }, "s1", "What merged in the last 2 hours?");
    expect(r).toMatchObject({ ok: true });
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen[1])).toContain("wi_b");
  });
});
