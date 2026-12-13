// Contexts, phase 1 (design 08-contexts): the chat's two read-only tools over enabled contexts, context_search and
// context_read, and the turn that names the context file it used. Fakes only: an in-memory reader (with symlinks), a
// scripted model and the pattern scanner; no live model, no remote service, no real file system.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { ChatToolBroker } from "../src/core/chat-agent-tools.js";
import { CONTEXT_READ_MAX_CHARS, CONTEXT_SEARCH_MAX_HITS, type ContextReader, contextTools } from "../src/core/contexts.js"; import { type ContextEntry } from "../src/shared/config-types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";

const SECRET = `ghp_${"Ab3".repeat(12)}`;

/** An in-memory, read-only file system: files, and symlinks (a link path → its target). Any other method throws. */
function fakeReader(files: Record<string, string>, links: Record<string, string> = {}): ContextReader & { calls: string[] } {
  const calls: string[] = [];
  const resolve = (p: string): string => {
    for (const [link, target] of Object.entries(links)) if (p === link || p.startsWith(`${link}/`)) return resolve(target + p.slice(link.length));
    return p;
  };
  const isDir = (p: string) => Object.keys(files).some((f) => f.startsWith(`${p}/`));
  const reader: ContextReader = {
    list: async (dir) => {
      calls.push(`list ${dir}`);
      const names = new Map<string, "file" | "dir" | "other">();
      for (const l of Object.keys(links)) if (l.startsWith(`${dir}/`) && !l.slice(dir.length + 1).includes("/")) names.set(l.slice(dir.length + 1), "other");
      for (const f of Object.keys(files)) {
        if (!f.startsWith(`${dir}/`)) continue;
        const [head, ...rest] = f.slice(dir.length + 1).split("/");
        names.set(head!, rest.length > 0 ? "dir" : "file");
      }
      return [...names].map(([name, type]) => ({ name, type }));
    },
    read: async (file) => {
      calls.push(`read ${file}`);
      const text = files[resolve(file)];
      if (text === undefined) throw new Error(`no file ${file}`);
      return text;
    },
    realpath: async (p) => {
      const r = resolve(p);
      return files[r] !== undefined || isDir(r) ? r : null;
    },
  };
  // Every call is to list, read or realpath: a write method would not exist, and asking for one throws.
  return new Proxy(Object.assign(reader, { calls }), {
    get: (t, k) => {
      if (!["list", "read", "realpath", "calls", "then"].includes(String(k))) throw new Error(`the reader has no ${String(k)}`);
      return Reflect.get(t, k);
    },
  });
}

const SCANNER = new PatternEgressScanner(async () => []);
const NOTES: ContextEntry = { name: "notes", path: "/ctx/notes", enabled: true };
const WIKI: ContextEntry = { name: "wiki", path: "/ctx/wiki", enabled: true };
const FILES = {
  "/ctx/notes/plan.md": "Goals\nLaunch on Friday\nthen rest",
  "/ctx/notes/sub/ideas.txt": "rockets to launch",
  "/ctx/notes/launch-name.md": "nothing here",
  "/ctx/notes/.git/config": "launch",
  "/ctx/notes/node_modules/x/readme.md": "launch",
  "/ctx/notes/.hidden/a.md": "launch",
  "/ctx/notes/big.md": "x".repeat(CONTEXT_READ_MAX_CHARS + 500),
  "/ctx/wiki/home.md": "the launch checklist",
  "/secret/key.txt": "launch keys",
};
const LINKS = { "/ctx/notes/escape": "/secret" };

const tool = (tools: ReturnType<typeof contextTools>, name: string) => tools.find((t) => t.name === name)!;

describe("the context tools are offered only for enabled contexts", () => {
  it("none is enabled: no context tool", () => {
    expect(contextTools([], fakeReader(FILES), SCANNER)).toEqual([]);
  });

  it("some are: context_search and context_read, both read-only, and the chat broker serves them", () => {
    const tools = contextTools([NOTES], fakeReader(FILES), SCANNER);
    expect(tools.map((t) => t.name)).toEqual(["context_search", "context_read"]);
    for (const t of tools) expect(t.read_only).toBe(true);
    expect(new ChatToolBroker(tools).allTools().map((t) => t.name)).toEqual(["context_search", "context_read"]);
  });

  it("context_read answers only an enabled context it was given", async () => {
    const r = await tool(contextTools([NOTES], fakeReader(FILES), SCANNER), "context_read").call({ context: "wiki", path: "home.md" });
    expect(r).toMatchObject({ ok: false, error_code: "not_found" });
  });
});

describe("context_search", () => {
  it("matches file names and text in every enabled context, skipping .git, node_modules and hidden folders", async () => {
    const r = await tool(contextTools([NOTES, WIKI], fakeReader(FILES, LINKS), SCANNER), "context_search").call({ query: "launch" });
    expect(r.ok).toBe(true);
    const hits = (r as { content: { hits: { context: string; path: string; line?: number; text?: string }[] } }).content.hits;
    expect(hits).toContainEqual({ context: "notes", path: "launch-name.md" });
    expect(hits).toContainEqual({ context: "notes", path: "plan.md", line: 2, text: "Launch on Friday" });
    expect(hits).toContainEqual({ context: "notes", path: "sub/ideas.txt", line: 1, text: "rockets to launch" });
    expect(hits).toContainEqual({ context: "wiki", path: "home.md", line: 1, text: "the launch checklist" });
    const paths = hits.map((h) => h.path);
    for (const skipped of [".git/config", "node_modules/x/readme.md", ".hidden/a.md"]) expect(paths).not.toContain(skipped);
    expect(paths.some((p) => p.startsWith("escape"))).toBe(false); // a symlink out of the context is never followed
  });

  it("only the named context when one is given", async () => {
    const r = await tool(contextTools([NOTES, WIKI], fakeReader(FILES), SCANNER), "context_search").call({ query: "launch", context: "wiki" });
    expect((r as { content: { hits: { context: string }[] } }).content.hits.map((h) => h.context)).toEqual(["wiki"]);
  });

  it("returns at most 20 hits and says there are more", async () => {
    const many = Object.fromEntries(Array.from({ length: CONTEXT_SEARCH_MAX_HITS + 10 }, (_, i) => [`/ctx/notes/n${String(i).padStart(2, "0")}.md`, "needle"]));
    const r = await tool(contextTools([NOTES], fakeReader(many), SCANNER), "context_search").call({ query: "needle" });
    expect(CONTEXT_SEARCH_MAX_HITS).toBe(20);
    expect(r).toMatchObject({ ok: true, content: { more: true } });
    expect((r as { content: { hits: unknown[] } }).content.hits.length).toBeLessThanOrEqual(20);
  });
});

describe("context_search by words", () => {
  const DOCS: ContextEntry = { name: "docs", path: "/ctx/docs", enabled: true };
  const FIXTURE = {
    "/ctx/docs/design/09-dashboard-chat.md": "# Chat\n\nThe sidebar lists each session and its history.\n",
    "/ctx/docs/design/aaa-other.md": "Nothing about it, except the word sidebar.",
    "/ctx/docs/design/notes.md": "# Plan\nthe chat session history sidebar is here",
    "/ctx/docs/design/.env": "chat session history sidebar",
    "/ctx/docs/design/zzz.md": "# chat session history sidebar\nbody",
  };
  const search = async (query: string, files: Record<string, string> = FIXTURE) => {
    const r = await tool(contextTools([DOCS], fakeReader(files), SCANNER), "context_search").call({ query });
    return (r as { content: { hits: { path: string; line?: number; text?: string }[]; more?: boolean } }).content;
  };

  it("finds the file that holds most of the words, though the whole query is nowhere", async () => {
    const { hits } = await search("chat session history sidebar");
    expect(hits.map((h) => h.path)).toContain("design/09-dashboard-chat.md");
  });

  it("ranks the exact phrase first, a heading above body text, then all words, then most of them", async () => {
    const { hits } = await search("chat session history sidebar");
    expect(hits.map((h) => h.path).slice(0, 2)).toEqual(["design/zzz.md", "design/notes.md"]);
    expect(hits[0]).toMatchObject({ line: 1, text: "# chat session history sidebar" });
    const one = await search("sidebar history session", { "/ctx/docs/design/aaa-other.md": "sidebar\nhistory", "/ctx/docs/design/09-dashboard-chat.md": "# Chat\nsidebar, session and history on one line" });
    expect(one.hits[0]!.path).toBe("design/09-dashboard-chat.md");
    expect(one.hits[0]).toMatchObject({ line: 2 });
  });

  it("a match in the path ranks above one in body text of the same tier", async () => {
    const { hits } = await search("sidebar", { "/ctx/docs/a.md": "the sidebar", "/ctx/docs/sidebar-notes.md": "x" });
    expect(hits.map((h) => h.path)).toEqual(["sidebar-notes.md", "a.md"]);
  });

  it("one word of four is no match; a denied path is never searched or named", async () => {
    const { hits } = await search("chat session history sidebar");
    expect(hits.map((h) => h.path)).not.toContain("design/.env");
    expect((await search("history rockets", { "/ctx/docs/a.md": "history only" })).hits).toEqual([]);
  });

  it("keeps the best 20 of the files that matched, and says there are more", async () => {
    const many = Object.fromEntries(Array.from({ length: CONTEXT_SEARCH_MAX_HITS + 5 }, (_, i) => [`/ctx/docs/f${String(i).padStart(2, "0")}.md`, "alpha beta gamma"]));
    many["/ctx/docs/zz-last.md"] = "alpha beta gamma delta";
    const out = await search("alpha beta gamma delta", many);
    expect(out.hits).toHaveLength(CONTEXT_SEARCH_MAX_HITS);
    expect(out.hits[0]!.path).toBe("zz-last.md");
    expect(out.more).toBe(true);
  });
});

describe("context_read", () => {
  const read = (args: unknown) => tool(contextTools([NOTES], fakeReader(FILES, LINKS), SCANNER), "context_read").call(args);

  it("reads a file inside its context and names the context and path", async () => {
    expect(await read({ context: "notes", path: "plan.md" })).toEqual({ ok: true, content: { context: "notes", path: "plan.md", text: FILES["/ctx/notes/plan.md"] } });
  });

  it("refuses a path that resolves outside its context, by .. or by a symlink", async () => {
    expect(await read({ context: "notes", path: "../../secret/key.txt" })).toMatchObject({ ok: false, error_code: "not_found" });
    expect(await read({ context: "notes", path: "escape/key.txt" })).toMatchObject({ ok: false, error_code: "not_found" });
  });

  it("returns at most 16,000 characters", async () => {
    const r = await read({ context: "notes", path: "big.md" });
    expect(CONTEXT_READ_MAX_CHARS).toBe(16_000);
    const content = (r as { content: { text: string; truncated?: boolean } }).content;
    expect(content.text.length).toBe(16_000);
    expect(content.truncated).toBe(true);
  });
});

type Step = Omit<LLMResponse, "usage" | "stop_reason">;
function scripted(steps: Step[]): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, ...(steps[seen.length - 1] ?? { text: "out of script" }) };
    },
  };
}
const call = (name: string, args: unknown) => ({ id: `c_${name}`, name, arguments: JSON.stringify(args) });

async function turnDeps(llm: LLMProvider, files: Record<string, string>): Promise<{ d: ChatDeps; store: SqlFactoryStore; scanner: PatternEgressScanner }> {
  const clock = new FakeClock("2026-12-04T09:00:00.000Z");
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  const scanner = new PatternEgressScanner(async () => []);
  return { store, scanner, d: { store, llm, broker: new ChatToolBroker(contextTools([NOTES], fakeReader(files), SCANNER)), clock, scanner, newTurnId: () => "ct_0" } };
}

describe("a chat turn that uses a context file", () => {
  it("the system prompt tells the model to name the context and the file's path", () => {
    expect(CHAT_SYSTEM).toContain("name the context and the file's path");
  });

  it("the system prompt names the factory repo context at origin/main and logs.tail", () => {
    expect(CHAT_SYSTEM).toMatch(/factory context is the factory's own repository at origin\/main, read-only/);
    expect(CHAT_SYSTEM).toContain("logs.tail");
  });

  it("a reply that does not name the file gets a line naming the context and the path", async () => {
    const llm = scripted([{ text: "", tool_calls: [call("context_read", { context: "notes", path: "plan.md" })] }, { text: "You launch on Friday." }]);
    const { d, store } = await turnDeps(llm, FILES);
    try {
      expect(await chatTurn(d, "s1", "When do I launch?")).toEqual({ ok: true, cost_usd: null, reply: "You launch on Friday.\n\nSource: notes: plan.md." });
    } finally {
      await store.close();
    }
  });

  it("a reply that names the path is left as it is", async () => {
    const llm = scripted([{ text: "", tool_calls: [call("context_read", { context: "notes", path: "plan.md" })] }, { text: "Friday (notes, plan.md)." }]);
    const { d, store } = await turnDeps(llm, FILES);
    try {
      expect(await chatTurn(d, "s1", "When?")).toEqual({ ok: true, cost_usd: null, reply: "Friday (notes, plan.md)." });
    } finally {
      await store.close();
    }
  });

  it("a secret in a file is removed before the model sees the rest, and the result still passes the tool_result scan", async () => {
    const llm = scripted([{ text: "", tool_calls: [call("context_read", { context: "notes", path: "keys.md" })] }, { text: "One token (notes, keys.md)." }]);
    const { d, store, scanner } = await turnDeps(llm, { "/ctx/notes/keys.md": `the token is ${SECRET}\nrotate it monthly` });
    const scan = vi.spyOn(scanner, "scan");
    try {
      expect(await chatTurn(d, "s1", "Show my keys.")).toMatchObject({ ok: true });
      expect(scan.mock.calls.some(([channel, content]) => channel === "tool_result" && content.includes("rotate it monthly"))).toBe(true);
      expect(JSON.stringify(llm.seen)).toContain("rotate it monthly");
      expect(JSON.stringify([llm.seen, await store.listChatMessages("s1")])).not.toContain(SECRET);
    } finally {
      await store.close();
    }
  });
});

describe("nothing writes into a context folder", () => {
  it("the tools only list, read and resolve paths through the reader", async () => {
    const reader = fakeReader(FILES, LINKS);
    const tools = contextTools([NOTES], reader, SCANNER);
    await tool(tools, "context_search").call({ query: "launch" });
    await tool(tools, "context_read").call({ context: "notes", path: "plan.md" });
    expect(reader.calls.every((c) => /^(list|read) /.test(c))).toBe(true);
  });

  it("the context code and its node fs binding import no write", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "src", "core", "contexts.ts"), "utf8");
    expect(src).not.toMatch(/node:fs|writeFile|appendFile|mkdir|rm\(|unlink|rename/);
    const compose = readFileSync(join(import.meta.dirname, "..", "src", "compose.ts"), "utf8");
    const binding = compose.slice(compose.indexOf("const CONTEXT_READER"), compose.indexOf("};", compose.indexOf("const CONTEXT_READER")));
    expect(binding).toContain("readdir");
    expect(binding).not.toMatch(/writeFile|appendFile|mkdir|rm\(|unlink|rename/);
  });
});
