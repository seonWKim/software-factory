// The Capabilities section's registry and read API (design 08-settings, 2026-11-13): the skills of the configured skill
// folders, the broker's tools and the provider entries, each with enabled, roles and last used (from stored runs), and
// no secret value in the response. Reading the list writes nothing.

import { describe, expect, it } from "vitest";
import { MODEL_RUN_KINDS } from "../src/shared/model-choice.js";
import type { SettingsBase } from "../src/core/settings.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import { harnessToolName } from "../src/impl/runner/tool-bridge.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { readSkills } from "../src/runtime/capabilities/capabilities.js";
import { respond } from "../src/ui/server.js";
import { readCapabilities } from "../src/ui/capabilities-api.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { BASE, MemStorage, SECRET, type Cap, caps, setup, skillFolder, useTmpDirs } from "./helpers/capabilities.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";

useTmpDirs();

/** Counts every store call that is not a read, so a test can say "no write". */
function counting(store: FactoryStore): { store: FactoryStore; writes: string[] } {
  const writes: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (typeof prop === "string" && !/^(get|list|read|count|find|has|is|migrate)/.test(prop)) writes.push(prop);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store: proxy, writes };
}

/** A finished implement run of a new item, with its usage's model and (optionally) a stored transcript. */
async function finishedRun(store: FactoryStore, clock: FakeClock, storage: MemStorage, n: number, model: string, transcript: string | null) {
  const it = (await store.createWorkItem({ ...issue(n), title: `Item ${n}` }, system)).item;
  const r0 = await store.transition({ id: it.id, expected_version: it.version, patch: {}, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: `k${n}` } });
  if (!r0.ok) throw new Error(r0.reason);
  const run = (await claimRequested(store, clock, r0.enqueued!, "w1"))!;
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null, model };
  await store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "checks_failed", detail: "x", infra: false, usage });
  if (transcript !== null) await storage.put(`transcripts/${it.id}/${run.id}.json`, new TextEncoder().encode(transcript));
  return run;
}

describe("GET /api/v1/settings/capabilities", () => {
  const TOOLS = [
    { name: "forge.preflight", description: "Read-only check.", read_only: true, origin: "broker" as const },
    { name: "git.store_branch", description: "Store a branch.", read_only: false, origin: "broker" as const },
  ];
  const PROVIDERS = [
    { interface: "runner" as const, plugin: "claude-code", selected: true, endpoint: null, models: null },
    { interface: "runner" as const, plugin: "openai-compatible", selected: false, endpoint: "api.example.com", models: { cheap: "m-small", standard: "m-mid", strong: "m-big" } },
    { interface: "llm" as const, plugin: "claude-cli", selected: true, endpoint: null, models: null },
  ];

  it("shows each tool's roles from the grants in force, and each provider entry's models and roles", async () => {
    const base: SettingsBase = { ...BASE, file: { tool_grants: { triage: ["forge.preflight"] } } };
    const { d, settings, store } = await setup({ skill_folders: [], tools: TOOLS, providers: PROVIDERS }, { base });
    await store.setSettingOverride({ key: "tool_grants", project: "", value: JSON.stringify({ triage: ["forge.preflight"], review: ["forge.preflight"] }), actor: "local:owner" });
    const list = await caps(d, settings);
    const by = (id: string) => list.find((c) => c.id === id)!;
    expect(by("tool:forge.preflight")).toMatchObject({ kind: "tool", enabled: true, roles: ["review", "triage"] });
    expect(by("tool:git.store_branch")).toMatchObject({ enabled: false, roles: [] });
    expect(by("runner:claude-code")).toMatchObject({ kind: "provider", enabled: true, roles: [...MODEL_RUN_KINDS] });
    expect(by("runner:claude-code").roles).toEqual(expect.arrayContaining(["triage", "implement", "review", "resolve", "routine"]));
    expect(by("runner:claude-code").models).toEqual([{ class: "cheap", model: "haiku" }, { class: "standard", model: "sonnet" }, { class: "strong", model: "opus" }]);
    expect(by("runner:openai-compatible")).toMatchObject({ enabled: false, roles: [], detail: "api.example.com" });
    expect(by("llm:claude-cli")).toMatchObject({ enabled: true, roles: ["improve"] });
    // The kinds come in order: skills, tools, then providers.
    const kinds = list.map((c) => c.kind);
    expect(kinds.indexOf("tool")).toBeLessThan(kinds.indexOf("provider"));
  });

  it("takes last used from stored runs: a tool or skill from the newest transcript that called it, a provider from the reported model", async () => {
    const folder = await skillFolder({ dirs: ["deploy"] });
    const { d, settings, store, storage, clock } = await setup({ skill_folders: [folder], tools: TOOLS, providers: PROVIDERS });
    const call = `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"${harnessToolName("forge.preflight")}","input":{}}]}}`;
    const skill = `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"deploy"}}]}}`;
    await finishedRun(store, clock, storage, 1, "claude-sonnet-4-5", `${call}\n${skill}\n`);
    const older = clock.now().toISOString();
    clock.advance(60_000);
    await finishedRun(store, clock, storage, 2, "claude-sonnet-4-5", `{"type":"result"}\n`);
    const newer = clock.now().toISOString();
    const list = await caps(d, settings);
    const by = (id: string) => list.find((c) => c.id === id)!;
    expect(by("tool:forge.preflight").last_used).toBe(older);
    expect(by("skill:deploy").last_used).toBe(older);
    expect(by("tool:git.store_branch").last_used).toBeNull();
    expect(by("runner:claude-code").last_used).toBe(newer);
    expect(by("runner:openai-compatible").last_used).toBeNull();
  });

  it("contains no secret value: a secret the SecretStore holds is withheld wherever it would appear", async () => {
    const folder = await skillFolder({ dirs: [`leak-${SECRET}`] });
    const providers = [{ interface: "runner" as const, plugin: "openai-compatible", selected: true, endpoint: "api.example.com", models: { cheap: SECRET, standard: "m", strong: "m" } }];
    const tools = [{ name: "forge.preflight", description: `token ${SECRET}`, read_only: true, origin: "broker" as const }];
    const { d, store, storage, clock } = await setup({ skill_folders: [folder], tools, providers }, { secrets: [SECRET] });
    await finishedRun(store, clock, storage, 1, "m", `{"secret":"${SECRET}"}\n`);
    const r = await respond(d, { method: "GET", url: "/api/v1/settings/capabilities", host: "127.0.0.1:4310" });
    expect(r.status).toBe(200);
    const body = r.body;
    expect(body).toContain("capabilities");
    expect(body).toContain("[withheld");
    expect(body).not.toContain(SECRET);
  });

  it("reading the list writes nothing to the store", async () => {
    const folder = await skillFolder({ dirs: ["deploy"] });
    const t = await setup({ skill_folders: [folder], tools: TOOLS, providers: PROVIDERS });
    await finishedRun(t.store, t.clock, t.storage, 1, "claude-sonnet-4-5", "{}\n");
    const c = counting(t.store);
    await readCapabilities({ ...t.d, store: c.store }, t.settings);
    expect(c.writes).toEqual([]);
  });

  it("is a 404 without the Settings wiring, and lists nothing without sources", async () => {
    const t = await setup({ skill_folders: [], tools: [], providers: [] });
    const { settings: _s, ...bare } = t.d;
    expect((await respond(bare, { method: "GET", url: "/api/v1/settings/capabilities", host: "127.0.0.1:4310" })).status).toBe(404);
    const plain: UiSettings = { ...t.settings };
    delete plain.editFile;
    expect(await caps(t.d, plain)).toEqual([]);
  });
});

