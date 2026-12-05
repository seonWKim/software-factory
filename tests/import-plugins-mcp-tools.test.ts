import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import pluginsCommand from "../src/cli/handlers/plugins/plugins.command.js";
import { Plugins } from "../src/plugin-set.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { startPackMcpServer } from "../src/impl/runner/pack-mcp-client.js";
import { MCP_LIST_STALE_MS, type StartMcpServer, importedMcpRefusals, listRequestedMcpTools, requestMcpToolLists } from "../src/import/mcp-tool-lists.js";
import type { PackMcpServer } from "../src/shared/agent-runner.js";
import { PackApprovalsStore } from "../src/packs/pack-approvals.store.js";
import { PackEntriesStore, canonicalJson, descriptionHash, readPointer } from "../src/packs/pack-entries.store.js";
import { WorkerPool } from "../src/worker/index.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config as fakeConfig, prompts as fakePrompts, silent, waitFor } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
// `factory plugins import` (design 11-plugin-import): scans the user-level Claude Code and Codex configs in a
// temporary HOME, stores MCP servers as pending pack entries with env key names only, and skill references.
import { ME, SENTINEL, temp, write, home, run, rows } from "./helpers/import-plugins-home.js";


// Phase 3 (design 11-plugin-import): the tools of an approved imported MCP server, listed by a worker from a request
// row the Plugins read writes. A fake stdio MCP server records its env and every method it was sent.

const DESCRIPTION_TEXT = "TOOL-DESCRIPTION-TEXT";

const FAKE_SERVER = `import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const record = process.argv[2];
writeFileSync(record, JSON.stringify({ env: process.env }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  appendFileSync(record, JSON.stringify({ method: msg.method }) + "\\n");
  if (msg.id === undefined) return;
  const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
    : msg.method === "tools/list" ? (msg.params && msg.params.cursor ? { tools: [{ name: "fetch", description: "${DESCRIPTION_TEXT}" }] } : { tools: [{ name: "search", description: "${DESCRIPTION_TEXT}" }], nextCursor: "p2" })
    : { content: [{ type: "text", text: "called" }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

/** The fake server's script and record file; `recorded` reads the env it started with and the methods it got. */
function fakeServer() {
  const dir = temp("sf-mcp-list-");
  const script = join(dir, "server.mjs");
  writeFileSync(script, FAKE_SERVER);
  const record = join(dir, "record.jsonl");
  const recorded = () => {
    const [first, ...rest] = readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    return { env: first!.env as Record<string, string>, methods: rest.map((r) => r.method), text: readFileSync(record, "utf8") };
  };
  return { command: process.execPath, args: [script, record], record, recorded };
}


/** A start that records each server it is asked for and lists `tools`, or throws when `tools` is null. */
function fakeStart(tools: string[] | null = ["search"], wait: Promise<void> = Promise.resolve()) {
  const calls: PackMcpServer[] = [];
  const start: StartMcpServer = async (server) => {
    calls.push(server);
    await wait;
    if (tools === null) throw new Error(`spawn ${server.command} ENOENT ${SENTINEL}`);
    return { tools: tools.map((name) => ({ name })), close: async () => {} };
  };
  return { calls, start };
}

async function listSetup() {
  const clock = new FakeClock("2026-11-16T09:00:00.000Z");
  const { store } = await newStore(clock);
  const db = storeSql(store);
  const now = () => clock.now().toISOString();
  const entries = new PackEntriesStore(db, now);
  const approvals = new PackApprovalsStore(db, now);
  const file = join(temp("sf-mcp-home-"), ".claude.json");
  const servers: Record<string, Record<string, unknown>> = {};
  /** Writes the imported server `name` into a Claude Code config (with an env value) and stores its pointer, as the import does. */
  const add = async (name: string, raw: Record<string, unknown>) => {
    servers[name] = { env: { DOCS_TOKEN: SENTINEL }, ...raw };
    writeFileSync(file, JSON.stringify({ mcpServers: servers }));
    const { description_hash } = (await readPointer({ source: "claude", file, key: name }))!;
    await entries.storePointer({ source: "claude", file, key: name, description_hash, added_by: ME }, false);
    clock.advance(1000);
    return { kind: "mcp_server" as const, name, description_hash };
  };
  /** Stores `descriptor` as a pack's MCP server, as `pack add` does. */
  const addPack = async (descriptor: Record<string, unknown>) => {
    const description_hash = descriptionHash(descriptor as never);
    await entries.insert({ kind: "mcp_server", name: String(descriptor.name), description_hash, module_hash: null, descriptor: canonicalJson(descriptor as never), credential_name: null, added_by: ME });
    clock.advance(1000);
    return { kind: "mcp_server" as const, name: String(descriptor.name), description_hash };
  };
  const decide = (ref: Awaited<ReturnType<typeof add>>, action: "approve" | "revoke" = "approve") => approvals.record(ref, action, ME as never);
  const lists = () => db.all("SELECT * FROM ext_mcp_tool_lists ORDER BY name");
  /** Every row of the approval and entry tables, as text. */
  const others = async () => JSON.stringify([await db.all("SELECT * FROM ext_packs_entries ORDER BY id"), await db.all("SELECT * FROM ext_packs_approvals ORDER BY seq")]);
  const request = () => requestMcpToolLists(db, now, ME);
  const list = (start: StartMcpServer, by = "host:1:0") => listRequestedMcpTools({ db, now, by, start });
  return { clock, store, db, add, addPack, decide, lists, others, request, list };
}

describe("plugins import: tools of an approved imported MCP server", () => {
  it("lists the tool names through startPackMcpServer with an empty env and no credential, calling only initialize and tools/list", async () => {
    const s = await listSetup();
    const f = fakeServer();
    const ref = await s.add("docs", { command: f.command, args: f.args });
    await s.decide(ref);
    vi.stubEnv("DOCS_TOKEN", SENTINEL);
    await s.request();
    expect(await s.lists()).toMatchObject([{ name: "docs", description_hash: ref.description_hash, status: "requested", requested_by: ME, tools: null }]);
    const before = await s.others();
    await s.list(startPackMcpServer);
    const [row] = await s.lists();
    expect(row).toMatchObject({ status: "listed", claimed_by: "host:1:0" });
    expect(JSON.parse(String(row!.tools))).toEqual(["search", "fetch"]);
    const rec = f.recorded();
    // macOS adds its own __CF_USER_TEXT_ENCODING to every process; nothing else is there.
    expect(Object.keys(rec.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING")).toEqual([]);
    expect(rec.text).not.toContain(SENTINEL);
    expect(rec.methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(rec.methods).not.toContain("tools/call");
    // Tool names only; the approval and entry tables are as they were.
    expect(JSON.stringify(await s.lists())).not.toContain(DESCRIPTION_TEXT);
    expect(await s.others()).toBe(before);
  });

  it("a waiting, off or changed server starts nothing, writes no request and lists no tools", async () => {
    const s = await listSetup();
    await s.add("waiting", { command: "w" });
    const off = await s.add("off", { command: "o" });
    await s.decide(off, "approve");
    await s.decide(off, "revoke");
    await s.decide(await s.add("changed", { command: "c" }));
    await s.add("changed", { command: "c", args: ["--new"] });
    const { calls, start } = fakeStart();
    await s.request();
    await s.list(start);
    expect(await s.lists()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("a pack MCP server (not imported) is not listed here", async () => {
    const s = await listSetup();
    await s.decide(await s.addPack({ name: "pack-docs", description: "A pack's server.", command: "d" }));
    await s.request();
    expect(await s.lists()).toEqual([]);
  });

  it("writes one request per description: a second read adds nothing, and a listed result stays", async () => {
    const s = await listSetup();
    await s.decide(await s.add("docs", { command: "d" }));
    await s.request();
    await s.request();
    expect(await s.lists()).toHaveLength(1);
    const { calls, start } = fakeStart();
    await s.list(start);
    await s.request();
    await s.list(start);
    expect(calls).toHaveLength(1);
    expect(await s.lists()).toMatchObject([{ status: "listed" }]);
  });

  it("two workers claim one request by a conditional update: the server starts once", async () => {
    const s = await listSetup();
    await s.decide(await s.add("docs", { command: "d" }));
    await s.request();
    let open!: () => void;
    const { calls, start } = fakeStart(["search"], new Promise<void>((r) => (open = r)));
    const both = Promise.all([s.list(start, "a:1:0"), s.list(start, "b:2:0")]);
    await waitFor(() => calls.length === 1);
    open();
    await both;
    expect(calls).toHaveLength(1);
    const [row] = await s.lists();
    expect(row).toMatchObject({ status: "listed" });
    expect(["a:1:0", "b:2:0"]).toContain(row!.claimed_by);
  });

  it("a running row left by a stopped worker is claimed again once stale", async () => {
    const s = await listSetup();
    await s.decide(await s.add("docs", { command: "d" }));
    await s.request();
    await s.db.run("UPDATE ext_mcp_tool_lists SET status = 'running', claimed_by = 'gone:1:0', updated_at = ?", [s.clock.now().toISOString()]);
    const { calls, start } = fakeStart();
    await s.list(start);
    expect(calls).toEqual([]);
    s.clock.advance(MCP_LIST_STALE_MS + 1000);
    await s.list(start);
    expect(await s.lists()).toMatchObject([{ status: "listed", claimed_by: "host:1:0" }]);
  });

  it("re-reads the approval before it starts the server: a revoked one ends not_approved and starts no process", async () => {
    const s = await listSetup();
    const ref = await s.add("docs", { command: "d" });
    await s.decide(ref);
    await s.request();
    await s.decide(ref, "revoke");
    const { calls, start } = fakeStart();
    await s.list(start);
    expect(calls).toEqual([]);
    expect(await s.lists()).toMatchObject([{ status: "not_approved", tools: null }]);
    // Approved again: the next read asks again.
    await s.decide(ref);
    await s.request();
    await s.list(start);
    expect(await s.lists()).toMatchObject([{ status: "listed" }]);
  });

  it("a URL-based server ends not_stdio and starts no process", async () => {
    const s = await listSetup();
    await s.decide(await s.add("remote", { type: "http", url: "https://mcp.example.com/mcp" }));
    await s.request();
    const { calls, start } = fakeStart();
    await s.list(start);
    expect(calls).toEqual([]);
    expect(await s.lists()).toMatchObject([{ status: "not_stdio", tools: null }]);
  });

  it("a server that does not start ends did_not_start with no error text stored", async () => {
    const s = await listSetup();
    await s.decide(await s.add("broken", { command: join(temp("sf-mcp-none-"), "no-such-server") }));
    await s.request();
    await s.list(startPackMcpServer);
    const rows = await s.lists();
    expect(rows).toMatchObject([{ status: "did_not_start", tools: null }]);
    const thrown = fakeStart(null);
    await s.decide(await s.add("crashes", { command: "c" }));
    await s.request();
    await s.list(thrown.start);
    const all = JSON.stringify(await s.lists());
    expect(all).not.toContain("ENOENT");
    expect(all).not.toContain(SENTINEL);
    expect((await s.lists()).map((r) => r.status)).toEqual(["did_not_start", "did_not_start"]);
  });

  it("owner answer 1: an imported server granted to a run is refused as not_started; a pack server is not", async () => {
    const s = await listSetup();
    await s.decide(await s.add("docs", { command: "d" }));
    await s.decide(await s.addPack({ name: "pack-docs", description: "A pack's server.", command: "p" }));
    const servers = [{ name: "docs", command: "d", args: [] }, { name: "pack-docs", command: "p", args: [] }];
    expect(await importedMcpRefusals(s.db, servers)).toEqual([{ grant: "pack:mcp_server:docs", reason: "not_started" }]);
  });

  it("the worker pool runs the injected listing on its tick and passes the run refusal to its workers", async () => {
    const s = await listSetup();
    const list = vi.fn(async () => {});
    const refusals = vi.fn(async () => []);
    const pool = new WorkerPool({
      id_prefix: "host:42", store: s.store, sandbox: new FakeSandbox(), runner: new FakeRunner({}), broker: new FakeBroker(), storage: new MemoryStorage(),
      clock: s.clock, config: fakeConfig, prompts: fakePrompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
      list_mcp_tools: list, imported_mcp_refusals: refusals,
    });
    expect(pool.workers.every((w) => w.plugins.imported_mcp_refusals === refusals)).toBe(true);
    const stop = new AbortController();
    const running = pool.run(stop.signal);
    await waitFor(() => list.mock.calls.length > 0);
    stop.abort();
    await running;
    expect(list).toHaveBeenCalled();
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
