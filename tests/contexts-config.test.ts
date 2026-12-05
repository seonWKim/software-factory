// Contexts, phase 1 (design 08-contexts): the top-level `contexts` key, checked at load with the extra_deny_paths
// rules; a refused entry is logged and stays off, and startup goes on. The owner switches a context at runtime with
// `contexts_enabled`, which chat.send reads at each send. Fakes only: a fake real path, a scripted model, a fake reader.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOP_LEVEL_KEYS } from "../src/config-keys.js";
import { CONTEXTS_KEY, type ContextReader, type ContextsCheck, contextsConfig, enabledContexts } from "../src/core/contexts.js";
import { OWNER_KEYS, SETTABLE_DEFAULTS, type SettingsBase, parseSettable } from "../src/core/settings.js"; import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { loadConfig } from "../src/load-config.js";
import { type SettingsDeps, runSettings } from "../src/settings-cmd.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { PROJECT, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The checks over a fake file system: `existing` folders exist, each as its own real path. */
function check(existing: readonly string[], over: Partial<ContextsCheck> = {}): ContextsCheck {
  return {
    home: "/home/o", expand: (p) => (p.startsWith("~/") ? `/home/o/${p.slice(2)}` : p),
    real: (p) => (existing.includes(p) ? p : null),
    repo: "/home/o/code/factory", state: "/home/o/code/factory/.factory", deny_paths: ["/home/o/.ssh", "/home/o/secret"], ...over,
  };
}

const FS = ["/home/o", "/home/o/notes", "/home/o/wiki", "/home/o/code", "/home/o/code/factory", "/home/o/code/factory/docs", "/home/o/secret", "/home/o/secret/inner"];

describe("the contexts key", () => {
  it("is a top-level key; each entry has name, path and enabled, which defaults to true", () => {
    expect(TOP_LEVEL_KEYS).toContain(CONTEXTS_KEY);
    const r = contextsConfig([{ name: "notes", path: "~/notes" }, { name: "wiki", path: "/home/o/wiki", enabled: false }], check(FS));
    expect(r.problems).toEqual([]);
    expect(r.contexts).toEqual([{ name: "notes", path: "/home/o/notes", enabled: true }, { name: "wiki", path: "/home/o/wiki", enabled: false }]);
  });

  it("a missing key means no contexts and no problem", () => {
    expect(contextsConfig(undefined, check(FS))).toEqual({ contexts: [], problems: [] });
  });

  it("refuses a relative path, a missing one, the repo or state folder (or an overlap), and a sandbox deny path, naming the entry and why", () => {
    const entries = [
      { name: "rel", path: "notes" },
      { name: "gone", path: "~/nothing" },
      { name: "repo", path: "/home/o/code/factory" },
      { name: "inrepo", path: "/home/o/code/factory/docs" },
      { name: "above", path: "/home/o/code" },
      { name: "denied", path: "/home/o/secret/inner" },
      { name: "notes", path: "~/notes" },
    ];
    const r = contextsConfig(entries, check(FS));
    expect(r.contexts.map((c) => c.name)).toEqual(["notes"]);
    const said = (name: string) => r.problems.filter((p) => p.startsWith(`contexts[${entries.findIndex((e) => e.name === name)}] "${name}"`));
    expect(said("rel")[0]).toMatch(/relative; it must be absolute or start with ~\/; it stays off$/);
    expect(said("gone")[0]).toMatch(/\(~\/nothing\) does not exist; it stays off$/);
    expect(said("repo")[0]).toContain("overlaps the repo path /home/o/code/factory");
    expect(said("inrepo")[0]).toContain("overlaps the repo path");
    expect(said("above").join("\n")).toContain("overlaps the state folder (state_dir)");
    expect(said("denied")[0]).toContain("overlaps the sandbox deny path /home/o/secret");
    for (const p of r.problems) expect(p).not.toContain("extra_deny_paths");
  });

  it("resolves symlinks before the overlap check: a link into the repo is refused", () => {
    const real = (p: string) => (p === "/home/o/link" ? "/home/o/code/factory/docs" : FS.includes(p) ? p : null);
    const r = contextsConfig([{ name: "link", path: "~/link" }], check(FS, { real }));
    expect(r.contexts).toEqual([]);
    expect(r.problems[0]).toContain("overlaps the repo path");
  });

  it("refuses a nameless or doubled entry and a non-boolean enabled; a non-list key turns every context off", () => {
    const r = contextsConfig([{ path: "~/notes" }, { name: "notes", path: "~/notes", enabled: "yes" }, { name: "wiki", path: "~/wiki" }, { name: "wiki", path: "~/notes" }], check(FS));
    expect(r.contexts.map((c) => c.name)).toEqual(["wiki"]);
    expect(r.problems).toHaveLength(3);
    expect(contextsConfig({ notes: "~/notes" }, check(FS)).contexts).toEqual([]);
  });
});

describe("contexts at load", () => {
  const REAL = (() => {
    const { toolchain: _t, ...rest } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    return rest;
  })();

  function root(): { dir: string; home: string } {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-contexts-")));
    const home = realpathSync(mkdtempSync(join(tmpdir(), "sf-contexts-home-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(home, ".config", "software-factory", ".env"));
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), "Do it.");
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs" }));
    return { dir, home };
  }

  it("with no contexts key loads none and warns nothing about contexts", async () => {
    const { dir } = root();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const loaded = await loadConfig(dir, { platform: "linux" });
    expect(loaded.contexts).toEqual([]);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("contexts");
  });

  it("logs each refused entry and leaves it off; startup goes on with the rest", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "sf-contexts-notes-")));
    const { dir, home } = root();
    mkdirSync(join(home, "kb"));
    symlinkSync(dir, join(home, "repo-link"));
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({
      ...REAL, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "runs",
      contexts: [{ name: "notes", path: outside }, { name: "kb", path: "~/kb", enabled: false }, { name: "missing", path: join(outside, "nope") }, { name: "repo", path: "~/repo-link" }, { name: "ssh", path: "~/.ssh" }],
    }));
    mkdirSync(join(home, ".ssh"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const loaded = await loadConfig(dir, { platform: "linux" });
    expect(loaded.contexts).toEqual([{ name: "notes", path: outside, enabled: true }, { name: "kb", path: join(home, "kb"), enabled: false }]);
    const logged = warn.mock.calls.flat().join("\n");
    expect(logged).toMatch(/contexts\[2\] "missing" .* does not exist; it stays off/);
    expect(logged).toMatch(/contexts\[3\] "repo" .* overlaps the repo path/);
    expect(logged).toMatch(/contexts\[4\] "ssh" .* overlaps the sandbox deny path/);
  });
});

describe("contexts_enabled: the owner's runtime switch", () => {
  it("is a settable, owner-only key: a map of context name to true or false, default empty", () => {
    expect(SETTABLE_KEYS).toContain("contexts_enabled");
    expect(OWNER_KEYS).toContain("contexts_enabled");
    expect(SETTABLE_DEFAULTS.contexts_enabled).toEqual({});
    expect(parseSettable("contexts_enabled", { notes: false, wiki: true })).toEqual({ notes: false, wiki: true });
    for (const bad of [[], "notes", { notes: "off" }, null]) expect(() => parseSettable("contexts_enabled", bad)).toThrow(/contexts_enabled must be an object/);
  });

  it("a name it lists wins over the config's enabled; a name it does not list keeps it", () => {
    const all = [{ name: "notes", path: "/n", enabled: true }, { name: "kb", path: "/k", enabled: false }, { name: "wiki", path: "/w", enabled: true }];
    expect(enabledContexts(all, {}).map((c) => c.name)).toEqual(["notes", "wiki"]);
    expect(enabledContexts(all, { notes: false, kb: true }).map((c) => c.name)).toEqual(["kb", "wiki"]);
  });

  it("a non-owner set is refused and stores nothing", async () => {
    const { store } = await newStore(new FakeClock());
    const d = settingsDeps(store, { actor: "local:other", mayOwn: async () => "Only the owner changes this key." });
    const r = await runSettings(d, { action: "set", key: "contexts_enabled", value: JSON.stringify({ notes: false }) });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("contexts_enabled changes only by the owner");
    expect(await store.listSettingOverrides()).toEqual([]);
  });

  it("chat.send reads it at each send: switched off, the next send offers no context tool, with no restart", async () => {
    const clock = new FakeClock("2026-12-04T09:00:00.000Z");
    const { store } = await newStore(clock);
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = { complete: async (req) => (seen.push(req), { stop_reason: "end", text: "ok", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }) };
    const reader: ContextReader = { list: async () => [], read: async () => "", realpath: async (p) => p };
    const pauses: UiPauses = { principal: async () => "local:owner" as UserId, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
    const settings = { ask: { llm, log: silent }, base: BASE, contexts: { entries: [{ name: "notes", path: "/n", enabled: true }], reader } } as unknown as UiSettings;
    const d: PauseDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings };
    const send = () => respond(d, {
      method: "POST", url: "/api/v1/chat/send", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify({ text: "hi" }),
    });
    const tools = () => (seen.at(-1)?.tools ?? []).map((t) => t.name);

    expect((await send()).status).toBe(200);
    expect(tools()).toEqual(expect.arrayContaining(["context_search", "context_read"]));
    expect((await runSettings(settingsDeps(store), { action: "set", key: "contexts_enabled", value: JSON.stringify({ notes: false }) })).ok).toBe(true);
    expect((await send()).status).toBe(200);
    expect(tools()).not.toContain("context_search");
    expect(tools()).not.toContain("context_read");
    expect(tools()).toContain("call_feature");
  });
});

const BASE: SettingsBase = { file: {}, layers: { defaults: {}, projects: {} } };

function settingsDeps(store: SettingsDeps["store"], over: Partial<SettingsDeps> = {}): SettingsDeps {
  return { store, base: BASE, repo: { owner: "o", name: "r" }, resolveProject: async () => PROJECT, actor: "local:owner", mayOwn: async () => null, mayApproveMerge: async () => null, ...over };
}
