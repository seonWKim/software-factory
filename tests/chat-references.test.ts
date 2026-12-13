// What the message box's `@` and `$` read and what the chat makes of a reference (design 04-chat-agent): contexts.files
// and plugins.skills.text through the real server, and a chat turn whose message names an item. Fakes for the model and
// the folders; the skill files are real ones in a temp folder.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTEXTS } from "../src/api/capabilities/contexts.js";
import { PLUGINS } from "../src/api/capabilities/plugins.js";
import { DECLARATIONS } from "../src/api/index.js";
import { ChatToolBroker } from "../src/core/chat-agent-tools.js";
import { chatTurn } from "../src/core/chat-agent.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { CONTEXT_FILES_MAX_ROWS, type ContextReader, contextFiles } from "../src/core/contexts.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { SkillRefsStore } from "../src/import/import-plugins.js";
import { sha256Hex } from "../src/shared/hash.js";
import type { LLMRequest } from "../src/shared/llm-provider.js";
import { HealthMonitor } from "../src/ui/health.js";
import { respond } from "../src/ui/server.js";
import type { UiSettings } from "../src/ui/settings-api.js";
import { tmp, useTmpDirs } from "./helpers/capabilities.js";
import { newStore } from "./helpers/store.js";

useTmpDirs();

/** Folders given as their file paths; `lists` counts how often a folder was listed. */
function readerOf(files: readonly string[]): ContextReader & { lists: string[] } {
  const lists: string[] = [];
  return {
    lists,
    list: async (dir) => {
      lists.push(dir);
      const names = new Map<string, "file" | "dir">();
      for (const f of files) {
        if (!f.startsWith(`${dir}/`)) continue;
        const [head, ...rest] = f.slice(dir.length + 1).split("/");
        names.set(head!, rest.length > 0 ? "dir" : "file");
      }
      return [...names].map(([name, type]) => ({ name, type }));
    },
    read: async () => { throw new Error("contexts.files reads no file"); },
    realpath: async (p) => p,
  };
}
const NOTES = { name: "notes", path: "/ctx/notes", enabled: true };
const OFF = { name: "private", path: "/ctx/private", enabled: false };
const SCANNER = new PatternEgressScanner(async () => []);
const NOW = new Date("2026-12-12T09:00:00Z");

async function server(files: readonly string[], folder = "/none") {
  const clock = new FakeClock(NOW.toISOString());
  const { store } = await newStore(clock);
  const settings = {
    base: { file: {}, layers: { defaults: {}, projects: {} } }, contexts: { entries: [NOTES, OFF], reader: readerOf(files), check: {} },
    editFile: { capabilities: async () => ({ skill_folders: [folder], tools: [], providers: [] }) },
  } as unknown as UiSettings;
  const d = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), settings };
  const get = async (url: string) => {
    const r = await respond(d, { method: "GET", url, host: "127.0.0.1:4310" });
    return { status: r.status, value: JSON.parse(String(r.body)) as Record<string, unknown> };
  };
  return { store, get };
}

describe("contexts.files", () => {
  it("is a declared GET, and answers the files of the contexts that are on whose path holds the words", async () => {
    expect(DECLARATIONS).toContain(CONTEXTS.find((c) => c.id === "contexts.files"));
    const { get } = await server(["/ctx/notes/plan.md", "/ctx/notes/plans/old.md", "/ctx/notes/a.md", "/ctx/notes/.env", "/ctx/notes/node_modules/plan.js", "/ctx/private/plan.md"]);
    // The file named so comes before the one in a folder named so.
    expect(await get("/api/v1/contexts/files?q=PLAN")).toEqual({ status: 200, value: { files: [{ context: "notes", path: "plan.md" }, { context: "notes", path: "plans/old.md" }] } });
    expect((await get("/api/v1/contexts/files")).value.files).toEqual(["a.md", "plan.md", "plans/old.md"].map((path) => ({ context: "notes", path })));
  });

  it("answers at most 20 rows, and finds a file near the top past a deep folder of thousands", async () => {
    const deep = Array.from({ length: 3_000 }, (_, i) => `/ctx/notes/archive/x/y/${i}.md`);
    const reader = readerOf([...deep, "/ctx/notes/work/plan.md"]);
    expect(await contextFiles(reader, SCANNER, [NOTES], "plan", NOW)).toEqual([{ context: "notes", path: "work/plan.md" }]);
    expect(await contextFiles(reader, SCANNER, [NOTES], "md", NOW)).toHaveLength(CONTEXT_FILES_MAX_ROWS);
    expect(CONTEXT_FILES_MAX_ROWS).toBe(20);
  });

  it("lists a folder once while a name is typed, and again after a while", async () => {
    const reader = readerOf(["/ctx/notes/plan.md"]);
    for (const q of ["p", "pl", "pla"]) await contextFiles(reader, SCANNER, [NOTES], q, NOW);
    expect(reader.lists).toEqual(["/ctx/notes"]);
    await contextFiles(reader, SCANNER, [NOTES], "plan", new Date(NOW.getTime() + 60_000));
    expect(reader.lists).toHaveLength(2);
  });

  it("a Korean name macOS stores in decomposed letters is found as it is typed, and answered as stored", async () => {
    const stored = "회의록.md".normalize("NFD");
    expect(await contextFiles(readerOf([`/ctx/notes/${stored}`]), SCANNER, [NOTES], "회의", NOW)).toEqual([{ context: "notes", path: stored }]);
  });
});

describe("plugins.skills.text", () => {
  const text = (name: string) => `/api/v1/plugins/skills/text?name=${encodeURIComponent(name)}`;
  async function skills() {
    const root = await tmp();
    const s = await server([], join(root, "folder"));
    const add = async (dir: string, name: string, body: string) => {
      await mkdir(join(root, dir, name), { recursive: true });
      const path = join(root, dir, name, "SKILL.md"), file = `---\nname: ${name}\ndescription: What it does.\n---\n${body}\n`;
      await writeFile(path, file);
      return { path, file };
    };
    const pointer = async (kind: "skill" | "command", name: string, body: string) => {
      const { path, file } = await add("imported", name, body);
      await new SkillRefsStore(storeSql(s.store), () => NOW.toISOString()).insert({ kind, source: "claude", name, path, sha256: sha256Hex(file) }, "local:me");
      return path;
    };
    return { ...s, add, pointer };
  }

  it("is a declared GET, and answers an imported or a folder skill's text without its front matter", async () => {
    expect(DECLARATIONS).toContain(PLUGINS.find((c) => c.id === "plugins.skills.text"));
    const { get, add, pointer } = await skills();
    await pointer("skill", "calm", "# Calm\nKeep it calm.");
    await add("folder", "local", "Local words.");
    expect(await get(text("calm"))).toEqual({ status: 200, value: { name: "calm", text: "# Calm\nKeep it calm." } });
    expect(await get(text("local"))).toEqual({ status: 200, value: { name: "local", text: "Local words." } });
  });

  it("takes 16,000 characters and refuses one more, naming the skill and the limit", async () => {
    const { get, pointer } = await skills();
    await pointer("skill", "fits", "x".repeat(16_000));
    await pointer("skill", "big", "x".repeat(16_001));
    expect((await get(text("fits"))).status).toBe(200);
    const r = await get(text("big"));
    expect(r.status).toBe(400);
    expect(r.value).toEqual({ error: "“big” can’t be sent: it has 16,001 characters, and a skill takes at most 16,000. Remove it to go on." });
  });

  it("404 for an unknown name and for a command, 409 for a skill whose file changed since its import", async () => {
    const { get, pointer } = await skills();
    await pointer("command", "deploy", "Run it.");
    await writeFile(await pointer("skill", "edited", "Before."), "After.");
    expect((await get(text("none"))).status).toBe(404);
    expect((await get(text("deploy"))).status).toBe(404);
    const changed = await get(text("edited"));
    expect(changed.status).toBe(409);
    expect(JSON.stringify(changed.value)).not.toContain("After.");
  });
});

describe("a reference in a message", () => {
  it("the model gets the item's id as written, and is told how to read each kind of reference", async () => {
    const clock = new FakeClock(NOW.toISOString());
    const { store } = await newStore(clock);
    const seen: LLMRequest[] = [];
    const llm = { complete: async (r: LLMRequest) => (seen.push(r), { stop_reason: "end" as const, text: "ok", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }) };
    const said = "Why does @wi_5a15722e4c6a4279962d2dd090a9d938 wait?";
    await chatTurn({ store, llm, broker: new ChatToolBroker([]), scanner: new PatternEgressScanner(async () => []), clock, newTurnId: () => "ct_1" }, "cs_1", said);
    expect(seen[0]!.messages.at(-1)).toMatchObject({ role: "user", content: said });
    expect(seen[0]!.system).toBe(CHAT_SYSTEM);
    expect(CHAT_SYSTEM).toContain("an item as @<id> (read it with items.get)");
    expect(CHAT_SYSTEM).toContain("a context file as @<context>/<path> (read it with context_read)");
    expect(CHAT_SYSTEM).toContain("a command as /<capability id> (find it in the feature map first");
  });
});
