import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { SUGGESTIONS } from "../src/api/capabilities/suggestions.js";
import { callCapability, callWrite, registryWrite } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import suggestionsCommand from "../src/cli/handlers/suggestions/suggestions.command.js";
import type { Loaded } from "../src/compose.js";
import type { CliEnvironment } from "../src/shared/cli-identity.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { NewSuggestion } from "../src/interfaces/factory-store.js";
import { loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { tempDir } from "./helpers/temp-dir.js";

// suggestions.list and suggestions.answer (phase 1 of 3 of local-task-tk_022dfa9e): declared once in
// src/api/capabilities/suggestions.ts and imported in src/api/index.ts; the answer takes accept or dismiss and an
// optional reason, and records the acting owner's user ID. `factory suggestions list|answer` calls both, in process.

const REPO_ROOT = join(import.meta.dirname, "..");
const OWNER = "local:owner@example.com" as UserId;
const sample = (n: number): NewSuggestion => ({ kind: "feedback", title: `Suggestion ${n}`, body: `pattern ${n}`, evidence: `ev_${n}`, proposed_action: `do ${n}` });

async function seeded() {
  const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
  const a = await store.insertSuggestion(sample(1));
  clock.advance(1000);
  const b = await store.insertSuggestion(sample(2));
  const d = { store, scanner: cleanScanner, clock, commands: { actor: OWNER, source: "environment", token: "" } } as unknown as ServerDeps;
  return { store, d, a, b };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the suggestions capabilities", () => {
  it("are declared once in src/api/capabilities/suggestions.ts and imported in src/api/index.ts", () => {
    expect(SUGGESTIONS.find((c) => c.id === "suggestions.list")).toMatchObject({ method: "GET", permission: "read", path: "/api/v1/suggestions" });
    expect(SUGGESTIONS.find((c) => c.id === "suggestions.answer")).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/suggestions/:id/answer" });
    for (const id of ["suggestions.list", "suggestions.answer"]) {
      expect(REGISTRY.capabilities.filter((c) => c.id === id), id).toHaveLength(1);
      expect(REGISTRY.capabilities.find((c) => c.id === id)).toBe(SUGGESTIONS.find((c) => c.id === id));
    }
    const index = readFileSync(join(REPO_ROOT, "src", "api", "index.ts"), "utf8");
    expect(index).toContain('import { SUGGESTIONS } from "./capabilities/suggestions.js";');
    expect(index).toMatch(/\.\.\.SUGGESTIONS\b/);
  });

  it("suggestions.list answers the stored suggestions newest first, at most limit", async () => {
    const { d, a, b } = await seeded();
    const all = await callCapability(REGISTRY, d, "suggestions.list", {}, new Withholder(cleanScanner));
    expect(all.status).toBe(200);
    expect((all.value as { suggestions: { id: string }[] }).suggestions.map((s) => s.id)).toEqual([b.id, a.id]);
    const one = await callCapability(REGISTRY, d, "suggestions.list", { limit: 1 }, new Withholder(cleanScanner));
    expect((one.value as { suggestions: { id: string }[] }).suggestions.map((s) => s.id)).toEqual([b.id]);
  });

  it("chat's call_feature reads suggestions.list through the registry, and cannot call suggestions.answer", async () => {
    const { d, a, b } = await seeded();
    const tool = callFeatureTool((id, input) => callCapability(REGISTRY, d, id, input, new Withholder(cleanScanner)), () => d.clock.now());
    const listed = await tool.call({ id: "suggestions.list", input: {} });
    expect(listed.ok && (listed.content as { result: { suggestions: { id: string }[] } }).result.suggestions.map((s) => s.id)).toEqual([b.id, a.id]);
    expect((await callCapability(REGISTRY, d, "suggestions.answer", { id: a.id, answer: "accept" }, new Withholder(cleanScanner))).status).toBe(405);
  });

  it("suggestions.answer takes accept or dismiss with an optional reason; any other or no answer is a 400", async () => {
    const { store, d, a, b } = await seeded();
    const w = new Withholder(cleanScanner);
    const at = (id: string) => `/api/v1/suggestions/${id}/answer`;
    for (const body of [{ answer: "maybe" }, { answer: "ACCEPT" }, {}, { answer: "accept", reason: 3 }]) {
      expect((await registryWrite(REGISTRY, d, at(a.id), body, w)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await store.listSuggestions(10)).every((s) => s.state === "new")).toBe(true);
    const ok = await registryWrite(REGISTRY, d, at(a.id), { answer: "accept", reason: "worth it" }, w);
    expect(ok).toMatchObject({ status: 200, value: { answered: true, suggestion: { id: a.id, state: "accepted", answer_reason: "worth it", answered_by: OWNER } } });
    const plain = await registryWrite(REGISTRY, d, at(b.id), { answer: "dismiss" }, w);
    expect(plain).toMatchObject({ status: 200, value: { answered: true, suggestion: { id: b.id, state: "dismissed", answer_reason: null } } });
    const again = await registryWrite(REGISTRY, d, at(a.id), { answer: "dismiss" }, w);
    expect(again).toMatchObject({ status: 200, value: { answered: false, suggestion: { state: "accepted", answer_reason: "worth it" } } });
    expect((await registryWrite(REGISTRY, d, at("sg_none"), { answer: "accept" }, w)).status).toBe(404);
  });

  it("an accept makes what the suggestion names: a refused creation is a 409 and the suggestion stays new; a skill's accept says nothing was made", async () => {
    const { store, d } = await seeded();
    const w = new Withholder(cleanScanner);
    const at = (id: string) => `/api/v1/suggestions/${id}/answer`;
    const bad = await store.insertSuggestion({ ...sample(3), kind: "automate", proposed_action: "not json" });
    const refused = await registryWrite(REGISTRY, d, at(bad.id), { answer: "accept" }, w);
    expect(refused.status).toBe(409);
    expect((await store.listSuggestions(10)).find((s) => s.id === bad.id)).toMatchObject({ state: "new", answered_at: null });
    const ok = await store.insertSuggestion({ ...sample(4), kind: "automate", proposed_action: JSON.stringify({ title: "T", cadence: "daily", spec: "09:00", zone: "UTC", action: "build", body: "Do it." }) });
    expect(await registryWrite(REGISTRY, d, at(ok.id), { answer: "accept" }, w)).toMatchObject({ status: 200, value: { answered: true, suggestion: { state: "became" } } });
    expect(await store.listSchedules({ check_pages: true })).toHaveLength(1);
    const skill = await store.insertSuggestion({ ...sample(5), kind: "skill", proposed_action: "{}" });
    expect(await registryWrite(REGISTRY, d, at(skill.id), { answer: "accept" }, w)).toMatchObject({ status: 200, value: { suggestion: { state: "accepted" }, reason: expect.stringContaining("creation path") } });
  });

  it("records the acting owner's user ID, never a display name, and refuses with no acting user", async () => {
    const { store, d, a, b } = await seeded();
    expect(await callWrite(REGISTRY, d, "suggestions.answer", { id: a.id, answer: "accept" }, "local:me" as UserId)).toMatchObject({ status: 200 });
    expect((await store.listSuggestions(10)).find((s) => s.id === a.id)).toMatchObject({ answered_by: "local:me" });
    const none = { ...d, commands: { actor: null, source: null, token: "" } } as unknown as ServerDeps;
    expect((await registryWrite(REGISTRY, none, `/api/v1/suggestions/${b.id}/answer`, { answer: "accept" }, new Withholder(cleanScanner))).status).toBe(503);
  });
});

// The CLI over a code root with the checked-in config on SQLite (no cli_user, so the identity comes from the environment).

const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
const SOURCE = join(REPO_ROOT, "src", "cli", "handlers", "suggestions", "suggestions.command.ts");

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function codeRoot(): string {
  const root = tempDir("sf-suggestions-code-", { real: true });
  for (const p of ["triage", "implement", "review"]) write(join(root, "prompts", `${p}.md`), `${p} base\n`);
  const { cli_user: _drop, ...rest } = REAL;
  const file = { ...rest, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" }, repo: { ...(REAL.repo as object), path: root }, state_dir: "state", worktrees_dir: "wt" };
  write(join(root, "factory.config.json"), JSON.stringify(file));
  write(join(root, "secrets", ".env"), "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(root, "secrets", ".env"));
  return root;
}

async function withStore<T>(root: string, fn: (s: Awaited<ReturnType<Plugins["store"]>>) => Promise<T>): Promise<T> {
  mkdirSync(join(root, "state", "db"), { recursive: true });
  const p = new Plugins(await loadConfig(root));
  const store = await p.store(await p.secrets(), new FakeClock());
  try {
    await store.migrate();
    return await fn(store);
  } finally {
    await store.close();
  }
}

async function run(args: string[], root: string, env: CliEnvironment = { gitEmail: "Owner@Example.com", osUser: "me" }) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const load = (): Promise<Loaded> => loadConfig(root);
    const code = await suggestionsCommand.run(args, { name: "suggestions", usage: "", wiring: buildCliWiring(), load, environment: async () => env });
    return { code, out, err };
  } finally {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
    vi.mocked(console.warn).mockRestore();
  }
}

describe("factory suggestions", () => {
  it("list prints the suggestions newest first, one line each, and says so when there are none", async () => {
    const root = codeRoot();
    expect(await run(["list"], root)).toMatchObject({ code: 0, out: ["no suggestions"] });
    const [a, b] = await withStore(root, async (s) => [await s.insertSuggestion(sample(1)), await s.insertSuggestion({ ...sample(2), kind: "link" })]);
    const r = await run(["list"], root);
    expect(r.code).toBe(0);
    expect(r.out.map((l) => l.split("  ")[1])).toEqual(expect.arrayContaining([a!.id, b!.id]));
    expect(r.out.find((l) => l.includes(b!.id))).toBe(`${b!.created_at}  ${b!.id}  link  new  Suggestion 2`);
  });

  it("answer accepts or dismisses with a reason, as the environment's user, and a second answer keeps the first", async () => {
    const root = codeRoot();
    const [a, b, c] = await withStore(root, async (s) => [await s.insertSuggestion(sample(1)), await s.insertSuggestion(sample(2)), await s.insertSuggestion(sample(3))]);
    expect(await run(["answer", a!.id, "accept", "saves", "time"], root)).toMatchObject({ code: 0, out: [`${a!.id}: accepted`] });
    expect(await run(["answer", b!.id, "dismiss"], root, { gitEmail: null, osUser: "me" })).toMatchObject({ code: 0, out: [`${b!.id}: dismissed`] });
    expect(await run(["answer", c!.id, "dismiss"], root, { gitEmail: null, osUser: null })).toMatchObject({ code: 0 });
    expect(await run(["answer", a!.id, "dismiss"], root)).toMatchObject({ code: 0, out: [`${a!.id} was already answered: accepted`] });
    const stored = await withStore(root, (s) => s.listSuggestions(10));
    expect(stored.find((s) => s.id === a!.id)).toMatchObject({ state: "accepted", answer_reason: "saves time", answered_by: "local:owner@example.com" });
    expect(stored.find((s) => s.id === b!.id)).toMatchObject({ state: "dismissed", answer_reason: null, answered_by: "local:me" });
    expect(stored.find((s) => s.id === c!.id)).toMatchObject({ state: "dismissed", answered_by: "local:anonymous" });
  });

  it("answer refuses any other answer and an unknown id; bad arguments print usage", async () => {
    const root = codeRoot();
    const r = await run(["answer", "sg_x", "maybe"], root);
    expect(r.code).toBe(1);
    expect((await run(["answer", "sg_none", "accept"], root)).code).toBe(1);
    for (const args of [[], ["nope"], ["list", "x"], ["answer"], ["answer", "sg_x"]]) {
      const bad = await run(args, root);
      expect(bad.code, args.join(" ")).toBe(1);
      expect(bad.err.join("\n")).toContain("usage: npm run factory -- suggestions answer <id> accept|dismiss [reason]");
    }
  });

  it("is a command named suggestions, whose code calls only the two capabilities through the registry and never the store", async () => {
    const { loadCommands } = await import("../src/cli/index.js");
    expect((await loadCommands()).has("suggestions")).toBe(true);
    const src = readFileSync(SOURCE, "utf8");
    expect([...new Set(src.match(/"[a-z_]+\.[a-z_-]+"/g))].sort()).toEqual(['"suggestions.answer"', '"suggestions.list"']);
    expect(src).toMatch(/callCapability\(REGISTRY, d, "suggestions\.list"/);
    expect(src).toMatch(/callWrite\(REGISTRY, d, "suggestions\.answer"/);
    expect(src).not.toMatch(/insertSuggestion|listSuggestions|answerSuggestion|withStore|openStore|\.store\b/);
  });
});
