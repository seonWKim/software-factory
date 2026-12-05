// Contexts, phase 2 (design 08-contexts): the owner's runtime list. contexts.list and contexts.set are declared once
// and served through the registry; contexts.set checks every entry with the load rules and writes nothing when one is
// refused; the `contexts` setting is owner-only, null means the file's list; chat.send reads the effective list at
// each send. Fakes only: a fake file system for the checks, a scripted model, a fake reader.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTEXTS } from "../src/api/capabilities/contexts.js";
import { DECLARATIONS } from "../src/api/index.js";
import type { ContextReader, ContextsCheck } from "../src/core/contexts.js";
import { OWNER_KEYS, SETTABLE_DEFAULTS, type SettingsBase, parseSettable } from "../src/core/settings.js"; import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

/** A fake file system: `existing` folders exist; `links` map a path to its real path. */
const EXISTING = ["/home/o", "/home/o/notes", "/home/o/wiki", "/home/o/kb-real", "/home/o/code", "/home/o/code/factory"];
const LINKS: Record<string, string> = { "/home/o/kb": "/home/o/kb-real" };
const CHECK: ContextsCheck = {
  home: "/home/o", expand: (p) => (p.startsWith("~/") ? `/home/o/${p.slice(2)}` : p),
  real: (p) => LINKS[p] ?? (EXISTING.includes(p) ? p : null),
  repo: "/home/o/code/factory", state: "/home/o/code/factory/.factory", deny_paths: ["/home/o/.ssh"],
};
const BASE: SettingsBase = { file: {}, layers: { defaults: {}, projects: {} } };
const FILE_LIST = [{ name: "file-notes", path: "/home/o/notes", enabled: true }];

async function deps(owner = true) {
  const clock = new FakeClock("2026-12-04T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner("local:owner" as UserId);
  const seen: LLMRequest[] = [];
  const llm: LLMProvider = { complete: async (req) => (seen.push(req), { stop_reason: "end", text: "ok", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }) };
  const reader: ContextReader = { list: async () => [], read: async () => "", realpath: async (p) => p };
  const pauses: UiPauses = {
    principal: async () => (owner ? "local:owner" : "local:other") as UserId,
    authorize: async () => (owner ? { allow: true } : { allow: false, reason: "Only the owner." }), csrfToken: newCsrfToken(), log: silent,
  };
  const settings = { ask: { llm, log: silent }, base: BASE, contexts: { entries: FILE_LIST, reader, check: CHECK } } as unknown as UiSettings;
  const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings };
  const req = (method: "GET" | "POST", url: string, body?: unknown) => respond(d, {
    method, url, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: body === undefined ? "" : JSON.stringify(body),
  });
  const json = async (r: Awaited<ReturnType<typeof req>>) => JSON.parse(String(r.body)) as Record<string, unknown>;
  return { store, seen, req, json };
}

describe("the two capabilities are declared once and registered", () => {
  it("contexts.list is GET read and contexts.set is POST owner, both in DECLARATIONS", () => {
    const list = CONTEXTS.find((c) => c.id === "contexts.list")!, set = CONTEXTS.find((c) => c.id === "contexts.set")!;
    expect(list).toMatchObject({ method: "GET", permission: "read", path: "/api/v1/contexts" });
    expect(set).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/contexts" });
    const ids = DECLARATIONS.map((c) => c.id);
    expect(ids).toContain("contexts.list");
    expect(ids).toContain("contexts.set");
    expect(readFileSync(join(import.meta.dirname, "..", "src", "api", "index.ts"), "utf8")).toContain('from "./capabilities/contexts.js"');
  });
});

describe("the contexts setting", () => {
  it("is settable, owner-only, null by default, and parses a list or null", () => {
    expect(SETTABLE_KEYS).toContain("contexts");
    expect(OWNER_KEYS).toContain("contexts");
    expect(OWNER_KEYS).toContain("contexts_enabled");
    expect(SETTABLE_DEFAULTS.contexts).toBeNull();
    expect(parseSettable("contexts", null)).toBeNull();
    expect(parseSettable("contexts", [{ name: "n", path: "/x" }])).toEqual([{ name: "n", path: "/x", enabled: true }]);
    for (const bad of ["x", [{ path: "/x" }], [{ name: "n", path: "/x" }, { name: "n", path: "/y" }], [{ name: "n", path: "/x", enabled: "no" }]]) {
      expect(() => parseSettable("contexts", bad)).toThrow(/contexts must be a list/);
    }
  });

  it("null: contexts.list answers the file's list", async () => {
    const { req, json } = await deps();
    const r = await req("GET", "/api/v1/contexts");
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ source: "file", contexts: [{ name: "file-notes", path: "/home/o/notes", enabled: true, on: true }] });
  });
});

describe("contexts.set", () => {
  it("stores each entry's checked real path and replaces the file's list", async () => {
    const { req, json, store } = await deps();
    const r = await req("POST", "/api/v1/contexts", { contexts: [{ name: "kb", path: "~/kb" }, { name: "wiki", path: "/home/o/wiki", enabled: false }] });
    expect(r.status).toBe(200);
    const want = [{ name: "kb", path: "/home/o/kb-real", enabled: true }, { name: "wiki", path: "/home/o/wiki", enabled: false }];
    expect(await json(r)).toEqual({ source: "settings", contexts: want.map((e) => ({ ...e, on: e.enabled })) });
    const row = (await store.listSettingOverrides()).find((o) => o.key === "contexts")!;
    expect(JSON.parse(row.value)).toEqual(want);
    expect(await json(await req("GET", "/api/v1/contexts"))).toMatchObject({ source: "settings" });
  });

  it("one refused entry writes nothing, and the answer names it and why", async () => {
    const { req, json, store } = await deps();
    const r = await req("POST", "/api/v1/contexts", { contexts: [{ name: "wiki", path: "/home/o/wiki" }, { name: "gone", path: "/home/o/nope" }, { name: "repo", path: "/home/o/code" }] });
    expect(r.status).toBe(400);
    const error = String((await json(r)).error);
    expect(error).toMatch(/Nothing was saved/);
    expect(error).toMatch(/"gone" \(\/home\/o\/nope\) does not exist/);
    expect(error).toMatch(/"repo" \(\/home\/o\/code\) .*overlaps the repo path/);
    expect(error).not.toContain("stays off");
    expect((await store.listSettingOverrides()).filter((o) => o.key === "contexts")).toEqual([]);
  });

  it("null goes back to the file's list", async () => {
    const { req, json } = await deps();
    expect((await req("POST", "/api/v1/contexts", { contexts: [{ name: "wiki", path: "/home/o/wiki" }] })).status).toBe(200);
    const r = await req("POST", "/api/v1/contexts", { contexts: null });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ source: "file", contexts: [{ name: "file-notes" }] });
  });

  it("anyone but the owner is refused and nothing is stored", async () => {
    const { req, store } = await deps(false);
    const r = await req("POST", "/api/v1/contexts", { contexts: [{ name: "wiki", path: "/home/o/wiki" }] });
    expect(r.status).toBe(403);
    expect(await store.listSettingOverrides()).toEqual([]);
  });

  it("writes only the setting row: the capability file imports no file write", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "src", "api", "capabilities", "contexts.ts"), "utf8");
    expect(src).not.toMatch(/node:fs|writeFile|appendFile|mkdir|rm\(|unlink|rename/);
  });
});

describe("chat.send reads the effective list at each send", () => {
  it("a set list replaces the file's from the next turn, with no restart; contexts_enabled still switches it", async () => {
    const { req, seen } = await deps();
    const send = () => req("POST", "/api/v1/chat/send", { text: "hi" });
    const described = () => (seen.at(-1)?.tools ?? []).find((t) => t.name === "context_search")?.description ?? "";

    expect((await send()).status).toBe(200);
    expect(described()).toContain("file-notes");
    expect((await req("POST", "/api/v1/contexts", { contexts: [{ name: "wiki", path: "/home/o/wiki" }] })).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(described()).toContain("wiki");
    expect(described()).not.toContain("file-notes");
    expect((await req("POST", "/api/v1/contexts", { contexts: [{ name: "wiki", path: "/home/o/wiki", enabled: false }] })).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(described()).toBe("");
  });
});

describe("factory contexts", () => {
  it("is a command named contexts, whose code calls only contexts.list and contexts.set", async () => {
    const { loadCommands } = await import("../src/cli/index.js");
    expect((await loadCommands()).has("contexts")).toBe(true);
    const src = readFileSync(join(import.meta.dirname, "..", "src", "cli", "handlers", "contexts", "contexts.command.ts"), "utf8");
    expect([...new Set(src.match(/"[a-z_]+\.[a-z_]+"/g))].sort()).toEqual(['"contexts.list"', '"contexts.set"']);
    for (const sub of ["list", "add", "remove", "enable", "disable"]) expect(src).toContain(`contexts ${sub}`);
    expect(src).not.toMatch(/node:fs|writeFile|setSettingOverride/);
  });
});
