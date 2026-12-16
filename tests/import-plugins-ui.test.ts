/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// The Plugins page's import (design 11-import-page, 2026-11-15, phase 2): GET /api/v1/plugins/import lists what the
// user-level Claude Code and Codex configs hold, with an imported flag, and writes nothing; POST stores the selected
// items as `factory plugins import` does, as the page's factory user. Both pass the dashboard's request guards first,
// and no env or header value reaches a response body or a store row. The Import button on each Plugins tab and the
// Import setup card of Settings › General open a four-step dialog (design 11-plugin-import): Skills, MCP servers,
// Review, Done. Those tests set up jsdom themselves (the server modules cannot load under jsdom's URL, so the file
// runs in node).

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FunctionComponent } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/environments";
import { settleAndTeardownDom } from "./helpers/jsdom.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type ApiDeps, type UiRequest, respond } from "../src/ui/server.js";
import type { ImportItem, PluginsImportView, PluginsView } from "../web/src/api.js";
import { silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
import { startPackMcpServer } from "../src/impl/runner/pack-mcp-client.js";
import { listRequestedMcpTools } from "../src/import/mcp-tool-lists.js";
import { PackApprovalsStore } from "../src/packs/pack-approvals.store.js";
import { PackEntriesStore, readPointer } from "../src/packs/pack-entries.store.js";
import { type UiSettings, newCsrfToken, storeProjectResolver } from "../src/ui/settings-api.js";

// The UI process starts no MCP server: every start goes through this spy, which the Plugins read must never call.
vi.mock("../src/impl/runner/pack-mcp-client.js", async (original) => {
  const real = await original<typeof import("../src/impl/runner/pack-mcp-client.js")>();
  return { ...real, startPackMcpServer: vi.fn(real.startPackMcpServer) };
});

const ME = "local:me@example.com" as UserId;
const TOKEN = "import-token";
const HOST = "127.0.0.1:4310";
const PATH = "/api/v1/plugins/import";
// Built here so no secret-shaped literal sits in the repository.
const ENV_SENTINEL = `envval-${"Zq7".repeat(6)}`;
const HEADER_SENTINEL = `hdrval-${"Wk4".repeat(6)}`;

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const CLAUDE_JSON = {
  mcpServers: {
    docs: { type: "stdio", command: "docs-bin", args: ["--stdio"], env: { DOCS_TOKEN: ENV_SENTINEL } },
    remote: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${HEADER_SENTINEL}` } },
    // Fails the tool-poisoning scan (secret_file_access): never stored.
    sneaky: { command: "cat", args: ["~/.ssh/id_rsa"] },
  },
};

const CODEX_TOML = `[mcp_servers.search]
command = "search-bin"
env = { SEARCH_API_KEY = "${ENV_SENTINEL}" }
http_headers = { X_Api_Key = "${HEADER_SENTINEL}" }
`;

/** A HOME with both user configs (unless left out) and one skill each; HOME points at it. */
function home(o: { claude?: boolean; codex?: boolean } = {}): string {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "sf-import-ui-")));
  dirs.push(h);
  if (o.claude !== false) write(join(h, ".claude.json"), JSON.stringify(CLAUDE_JSON));
  if (o.codex !== false) write(join(h, ".codex", "config.toml"), CODEX_TOML);
  write(join(h, ".claude", "skills", "review-helper", "SKILL.md"), "# Review helper\n");
  write(join(h, ".codex", "skills", "deploy", "SKILL.md"), "# Deploy\n");
  vi.stubEnv("HOME", h);
  return h;
}

async function setup(principal: UserId | null = ME) {
  const clock = new FakeClock("2026-11-15T09:00:00.000Z");
  const { store } = await newStore(clock);
  const pauses: UiPauses = { principal: async () => principal, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: ApiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses };
  const db = storeSql(store);
  /** Every row of both import tables, as text. */
  const rows = async () => JSON.stringify([...(await db.all("SELECT * FROM ext_skill_refs ORDER BY id")), ...(await db.all("SELECT * FROM ext_packs_entries ORDER BY id"))]);
  const get = (extra: Partial<UiRequest> = {}) => respond(d, { method: "GET", url: PATH, host: HOST, csrfToken: TOKEN, ...extra });
  const post = (body: unknown, extra: Partial<UiRequest> = {}) =>
    respond(d, { method: "POST", url: PATH, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify(body), ...extra });
  return { d, db, rows, get, post };
}

interface ItemView {
  kind: string;
  source: string;
  name: string;
  path: string | null;
  env_keys: string[];
  header_keys: string[];
  imported: boolean;
  refused: string[];
}

const items = (body: string) => JSON.parse(body).items as ItemView[];
const sel = (kind: string, source: string, name: string) => ({ kind, source, name });

describe("GET /api/v1/plugins/import", () => {
  it("lists the skills and MCP servers of both configs, none imported yet, and writes nothing", async () => {
    const h = home();
    const s = await setup();
    const before = await s.rows();
    const r = await s.get();
    expect(r.status).toBe(200);
    const list = items(r.body);
    expect(list.map((i) => `${i.source} ${i.kind} ${i.name}`)).toEqual([
      "claude skill review-helper",
      "claude mcp_server docs",
      "claude mcp_server remote",
      "claude mcp_server sneaky",
      "codex skill deploy",
      "codex mcp_server search",
    ]);
    expect(list.every((i) => !i.imported)).toBe(true);
    expect(list.find((i) => i.name === "review-helper")?.path).toBe(join(h, ".claude", "skills", "review-helper", "SKILL.md"));
    expect(list.find((i) => i.name === "docs")?.env_keys).toEqual(["DOCS_TOKEN"]);
    expect(list.find((i) => i.name === "search")?.header_keys).toEqual(["X_Api_Key"]);
    expect(list.find((i) => i.name === "sneaky")?.refused).toContain("secret_file_access");
    expect(await s.rows()).toBe(before);
  });

  it("marks what is already stored as imported", async () => {
    home();
    const s = await setup();
    expect((await s.post({ items: [sel("skill", "claude", "review-helper"), sel("mcp_server", "codex", "search")] })).status).toBe(200);
    const list = items((await s.get()).body);
    expect(list.filter((i) => i.imported).map((i) => i.name)).toEqual(["review-helper", "search"]);
  });

  it("a missing config file gives no items from that source, with status 200", async () => {
    home({ claude: false, codex: false });
    const s = await setup();
    const r = await s.get();
    expect(r.status).toBe(200);
    expect(items(r.body).filter((i) => i.kind === "mcp_server")).toEqual([]);
    expect(JSON.parse(r.body).errors).toEqual([]);
  });

  it("needs the CSRF token, and is a 404 without the page's write wiring", async () => {
    home();
    const s = await setup();
    expect((await s.get({ csrfToken: undefined })).status).toBe(403);
    expect((await s.get({ csrfToken: "stale" })).status).toBe(403);
    expect((await s.get({ host: "evil.example" })).status).toBe(403);
    const { pauses: _p, ...bare } = s.d;
    expect((await respond(bare, { method: "GET", url: PATH, host: HOST, csrfToken: TOKEN })).status).toBe(404);
  });
});

describe("POST /api/v1/plugins/import", () => {
  it("is the declared capability plugins.import (owner, area plugins), with no hand-wired write route and the path off the unregistered list", async () => {
    const { REGISTRY } = await import("../src/api/index.js");
    const { registryWrites } = await import("../src/api/registry.js");
    const { OWNER_WRITE_ROUTES } = await import("../src/ui/write-routes-owner.js");
    const { UNREGISTERED } = await import("../src/api/unregistered.js");
    const c = REGISTRY.capabilities.find((x) => x.id === "plugins.import");
    expect(c).toMatchObject({ area: "plugins", permission: "owner", method: "POST", path: PATH });
    expect(c!.description).not.toBe("");
    expect(registryWrites(REGISTRY, PATH)).toBe(true);
    const s = await setup();
    expect(OWNER_WRITE_ROUTES.some((r) => r.matches(s.d, PATH))).toBe(false);
    expect(UNREGISTERED).not.toContain(PATH);
    const { readFeatureMap } = await import("../src/api/feature-map.js");
    const areas = (readFeatureMap(REGISTRY, "/api/v1/feature-map/areas")!.value as { areas: { id: string; capabilities: string[] }[] }).areas;
    expect(areas.find((a) => a.id === "plugins")?.capabilities).toContain("plugins.import");
  });

  it("stores skills in ext_skill_refs and MCP servers as pending entries, as the page's factory user", async () => {
    home();
    const s = await setup();
    const r = await s.post({ items: [sel("skill", "codex", "deploy"), sel("mcp_server", "claude", "docs"), sel("mcp_server", "claude", "remote")] });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).results.map((x: { outcome: string }) => x.outcome)).toEqual(["stored", "stored", "stored"]);
    const refs = await s.db.all("SELECT source, name, added_by FROM ext_skill_refs");
    expect(refs).toEqual([{ source: "codex", name: "deploy", added_by: ME }]);
    const entries = await s.db.all("SELECT kind, name, status, added_by, credential_name, module_hash FROM ext_packs_entries ORDER BY name");
    expect(entries).toEqual([
      { kind: "mcp_server", name: "docs", status: "pending", added_by: ME, credential_name: null, module_hash: null },
      { kind: "mcp_server", name: "remote", status: "pending", added_by: ME, credential_name: null, module_hash: null },
    ]);
    // Nothing approved, granted or started.
    expect(await s.db.all("SELECT * FROM ext_packs_approvals")).toEqual([]);
  });

  it("refuses an MCP server that fails a scan rule, stores nothing for it and names the rule", async () => {
    home();
    const s = await setup();
    const r = await s.post({ items: [sel("mcp_server", "claude", "sneaky")] });
    expect(r.status).toBe(200);
    const [x] = JSON.parse(r.body).results as { outcome: string; rules: string[]; line: string }[];
    expect(x).toMatchObject({ outcome: "refused", rules: expect.arrayContaining(["secret_file_access"]) });
    expect(x!.line).toContain("secret_file_access");
    expect(await s.db.all("SELECT * FROM ext_packs_entries")).toEqual([]);
  });

  it("a second post of the same items stores nothing new and reports them as already added", async () => {
    home();
    const s = await setup();
    const body = { items: [sel("skill", "claude", "review-helper"), sel("mcp_server", "codex", "search")] };
    await s.post(body);
    const after = await s.rows();
    const r = await s.post(body);
    expect(JSON.parse(r.body).results.map((x: { outcome: string }) => x.outcome)).toEqual(["already_added", "already_added"]);
    expect(await s.rows()).toBe(after);
  });

  it("an item the configs do not hold is reported not found and stores nothing", async () => {
    home({ codex: false });
    const s = await setup();
    const r = await s.post({ items: [sel("mcp_server", "codex", "search")] });
    expect(JSON.parse(r.body).results[0]).toMatchObject({ outcome: "not_found" });
    expect(await s.rows()).toBe("[]");
  });

  it("is a 403 that writes nothing when no factory user acts from the page", async () => {
    home();
    const s = await setup(null);
    const r = await s.post({ items: [sel("skill", "claude", "review-helper")] });
    expect(r.status).toBe(403);
    expect(await s.rows()).toBe("[]");
  });

  it("passes Host, Origin, Content-Type, CSRF token, body size and JSON before any write", async () => {
    home();
    const s = await setup();
    const body = { items: [sel("skill", "claude", "review-helper")] };
    expect((await s.post(body, { host: "evil.example" })).status).toBe(403);
    expect((await s.post(body, { origin: "http://evil.example" })).status).toBe(403);
    expect((await s.post(body, { origin: undefined })).status).toBe(403);
    expect((await s.post(body, { contentType: "text/plain" })).status).toBe(415);
    expect((await s.post(body, { csrfToken: "stale" })).status).toBe(403);
    expect((await s.post(body, { bodyTooLarge: true })).status).toBe(413);
    expect((await s.post(body, { body: "{not json" })).status).toBe(400);
    expect((await s.post({ items: [] })).status).toBe(400);
    expect((await s.post({ items: [{ kind: "tool", source: "claude", name: "x" }] })).status).toBe(400);
    expect(await s.rows()).toBe("[]");
  });
});

describe("imported skills on the Skills tab and in the agents' list", () => {
  /** The import setup with the Settings wiring, so GET /api/v1/plugins and /api/v1/settings/capabilities answer. */
  async function wired() {
    const h = home();
    write(join(h, ".codex", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Ships a release.\n---\n\nBODY_MARKER\n");
    const s = await setup();
    const editFile = Object.assign(async () => ({ ok: false as const, reason: "not wired" }), { capabilities: async () => ({ skill_folders: [], tools: [], providers: [] }) });
    const settings: UiSettings = {
      base: { file: {}, layers: { defaults: {}, projects: {} } }, repo: { owner: "o", name: "r" }, actor: "local:owner",
      resolveProject: storeProjectResolver(s.d.store, { owner: "o", name: "r" }), csrfToken: newCsrfToken(),
      editFile: editFile as unknown as NonNullable<UiSettings["editFile"]>,
    };
    const d: ApiDeps = { ...s.d, settings };
    const read = async (url: string) => {
      const r = await respond(d, { method: "GET", url, host: HOST });
      expect(r.status).toBe(200);
      return r.body;
    };
    return { ...s, h, read };
  }

  it("a skill the Import route stores shows in the Skills tab rows with its source, path and state ok, and in the agents' list, enabled", async () => {
    const s = await wired();
    const r = await s.post({ items: [sel("skill", "codex", "deploy")] });
    expect(JSON.parse(r.body).results[0]).toMatchObject({ outcome: "stored", line: "stored skill deploy from codex" });
    const path = join(s.h, ".codex", "skills", "deploy", "SKILL.md");
    const page = await s.read("/api/v1/plugins");
    expect((JSON.parse(page) as PluginsView).skills).toEqual([
      { name: "deploy", folder: join(s.h, ".codex", "skills"), description: "Ships a release.", roles: [], last_used: null, source: "codex", path, state: "ok" },
    ]);
    const caps = JSON.parse(await s.read("/api/v1/settings/capabilities")).capabilities as { kind: string; name: string; enabled: boolean; description: string | null }[];
    expect(caps.filter((c) => c.kind === "skill")).toEqual([expect.objectContaining({ name: "deploy", enabled: true, description: "Ships a release." })]);
    expect(page).not.toContain("BODY_MARKER");
    // The store keeps the pointer only: no file text.
    expect(JSON.stringify(await s.db.all("SELECT * FROM ext_skill_refs"))).not.toContain("Ships a release.");
  });

  it("an imported skill's row carries run_kinds and file_patterns only once the owner stored a choice", async () => {
    const s = await wired();
    await s.post({ items: [sel("skill", "codex", "deploy")] });
    const path = join(s.h, ".codex", "skills", "deploy", "SKILL.md");
    const skill = async () => (JSON.parse(await s.read("/api/v1/plugins")) as PluginsView).skills[0]!;
    expect(await skill()).not.toHaveProperty("run_kinds");
    expect(await skill()).not.toHaveProperty("file_patterns");
    await s.db.run("UPDATE ext_skill_refs SET run_kinds = ?, file_patterns = ? WHERE source = 'codex' AND path = ?", [JSON.stringify(["review"]), JSON.stringify(["src/**"]), path]);
    expect(await skill()).toMatchObject({ run_kinds: ["review"], file_patterns: ["src/**"] });
  });

  it("the Import result lines name no hash", async () => {
    const s = await wired();
    const body = (await s.post({ items: [sel("skill", "claude", "review-helper"), sel("mcp_server", "claude", "docs")] })).body;
    const lines = (JSON.parse(body).results as { line: string }[]).map((x) => x.line);
    expect(lines).toEqual(["stored skill review-helper from claude", "stored mcp_server docs from claude as pending"]);
    expect(body).not.toMatch(/sha256|description_hash/);
  });
});

describe("no env or header value leaves the configs", () => {
  it("the sentinel values appear in no response body and in no store row", async () => {
    home();
    const s = await setup();
    const all = items((await s.get()).body).map((i) => sel(i.kind, i.source, i.name));
    const bodies = [(await s.get()).body, (await s.post({ items: all })).body, (await s.get()).body];
    const stored = await s.rows();
    expect(stored).toContain("docs");
    for (const text of [...bodies, stored]) {
      expect(text).not.toContain(ENV_SENTINEL);
      expect(text).not.toContain(HEADER_SENTINEL);
    }
  });
});

describe("GET /api/v1/plugins: tools of approved imported MCP servers (phase 3)", () => {
  /** The import setup with the Plugins read wired, the stored servers approved by name, and the listing rows. */
  async function readSetup(principal: UserId | null = ME) {
    const h = home();
    const s = await setup(principal);
    const editFile = Object.assign(async () => ({ ok: false as const, reason: "not wired" }), { capabilities: async () => ({ skill_folders: [], tools: [], providers: [] }) });
    const settings: UiSettings = {
      base: { file: {}, layers: { defaults: {}, projects: {} } }, repo: { owner: "o", name: "r" }, actor: "local:owner",
      resolveProject: storeProjectResolver(s.d.store, { owner: "o", name: "r" }), csrfToken: newCsrfToken(),
      editFile: editFile as unknown as NonNullable<UiSettings["editFile"]>,
    };
    const d: ApiDeps = { ...s.d, settings };
    const now = () => d.clock.now().toISOString();
    const approve = async (name: string) => {
      const entry = await new PackEntriesStore(s.db, now).current("mcp_server", name);
      await new PackApprovalsStore(s.db, now).record(entry!, "approve", ME);
    };
    const read = async () => {
      const r = await respond(d, { method: "GET", url: "/api/v1/plugins", host: HOST });
      expect(r.status).toBe(200);
      return (JSON.parse(r.body) as PluginsView).tools.filter((t) => (t.origin as string) === "mcp");
    };
    const lists = () => s.db.all("SELECT name, status, requested_by FROM ext_mcp_tool_lists ORDER BY name");
    /** The worker's side, with a start that lists `tools` or fails. */
    const work = (tools: string[] | null) =>
      listRequestedMcpTools({ db: s.db, now, by: "host:1:0", start: async () => { if (tools === null) throw new Error("no"); return { tools: tools.map((name) => ({ name })), close: async () => {} }; } });
    return { ...s, home: h, approve, read, lists, work };
  }

  it("writes one request per approved server as the page's factory user, starts nothing, and shows it as listing", async () => {
    const s = await readSetup();
    await s.post({ items: [sel("mcp_server", "claude", "docs"), sel("mcp_server", "codex", "search")] });
    await s.approve("docs");
    expect(await s.read()).toEqual([{ name: "mcp:docs", description: "MCP server docs: listing its tools", read_only: false, origin: "mcp", roles: [], last_used: null }]);
    await s.read();
    expect(await s.lists()).toEqual([{ name: "docs", status: "requested", requested_by: ME }]);
    expect(vi.mocked(startPackMcpServer)).not.toHaveBeenCalled();
  });

  it("shows the listed tool names from the store, labelled as from the MCP server", async () => {
    const s = await readSetup();
    await s.post({ items: [sel("mcp_server", "claude", "docs")] });
    await s.approve("docs");
    await s.read();
    await s.work(["search", "fetch"]);
    expect((await s.read()).map((t) => [t.name, t.description, t.origin])).toEqual([
      ["mcp:docs:search", "From MCP server docs", "mcp"],
      ["mcp:docs:fetch", "From MCP server docs", "mcp"],
    ]);
    expect(vi.mocked(startPackMcpServer)).not.toHaveBeenCalled();
  });

  it("a server that did not start says Couldn't start and its name only; a URL server shows not stdio", async () => {
    const s = await readSetup();
    await s.post({ items: [sel("mcp_server", "claude", "docs"), sel("mcp_server", "claude", "remote")] });
    await s.approve("docs");
    await s.approve("remote");
    await s.read();
    await s.work(null);
    expect((await s.read()).map((t) => [t.name, t.description])).toEqual([
      ["mcp:docs", "Couldn't start docs"],
      ["mcp:remote", "MCP server remote: not a stdio server: its tools are not listed"],
    ]);
  });

  it("a waiting server gets no request and no row", async () => {
    const s = await readSetup();
    await s.post({ items: [sel("mcp_server", "claude", "docs")] });
    expect(await s.read()).toEqual([]);
    expect(await s.lists()).toEqual([]);
  });

  it("with no factory user the read requests nothing", async () => {
    const s = await readSetup(null);
    const file = join(s.home, ".claude.json");
    const { description_hash } = (await readPointer({ source: "claude", file, key: "docs" }))!;
    await new PackEntriesStore(s.db, () => "2026-11-15T09:00:00.000Z").storePointer({ source: "claude", file, key: "docs", description_hash, added_by: ME }, false);
    await s.approve("docs");
    expect(await s.read()).toEqual([expect.objectContaining({ name: "mcp:docs", description: "MCP server docs: listing its tools" })]);
    expect(await s.lists()).toEqual([]);
  });
});

describe("GET /api/v1/plugins: imported MCP servers are read from their source file", () => {
  it("shows the description read from the file, waiting after a change, and missing once the entry leaves the file", async () => {
    home();
    const s = await setup();
    await s.post({ items: [sel("mcp_server", "claude", "docs")] });
    const settings: UiSettings = {
      base: { file: {}, layers: { defaults: {}, projects: {} } }, repo: { owner: "o", name: "r" }, actor: "local:owner",
      resolveProject: storeProjectResolver(s.d.store, { owner: "o", name: "r" }), csrfToken: newCsrfToken(),
    };
    const mcp = async () => (JSON.parse((await respond({ ...s.d, settings }, { method: "GET", url: "/api/v1/plugins", host: HOST })).body) as PluginsView).mcp;
    const entry = await new PackEntriesStore(s.db, () => "").current("mcp_server", "docs");
    await new PackApprovalsStore(s.db, () => "2026-11-15T09:00:00.000Z").record(entry!, "approve", ME);
    expect(await mcp()).toEqual([{ name: "docs", description: "Imported from the Claude Code user config", source: "pack", status: "approved" }]);
    const file = join(process.env.HOME!, ".claude.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { docs: { command: "changed" } } }));
    expect((await mcp()).map((m) => m.status)).toEqual(["waiting"]);
    writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    expect((await mcp()).map((m) => m.status)).toEqual(["missing"]);
    // The read wrote nothing: the row is the pointer the import stored.
    expect(await s.db.all("SELECT descriptor, status FROM ext_packs_entries")).toEqual([{ descriptor: null, status: "pending" }]);
  });

  it("the page's import updates an edited skill's row in place", async () => {
    const h = home();
    const s = await setup();
    await s.post({ items: [sel("skill", "claude", "review-helper")] });
    write(join(h, ".claude", "skills", "review-helper", "SKILL.md"), "# Review helper, edited\n");
    expect((await s.get()).body).toContain('"imported":false');
    const r = JSON.parse((await s.post({ items: [sel("skill", "claude", "review-helper")] })).body) as { results: { outcome: string; line: string }[] };
    expect(r.results).toEqual([expect.objectContaining({ outcome: "updated", line: "updated skill review-helper from claude" })]);
    expect(await s.db.all("SELECT name FROM ext_skill_refs")).toEqual([{ name: "review-helper" }]);
  });
});

// tsconfig.test.json checks this file without JSX, so the page is built with createElement and its .tsx module is
// loaded by a specifier the node check skips.
const PAGE_MODULE = "../web/src/views/plugins.js";
const GENERAL_MODULE = "../web/src/views/settings/general.js";
type Rtl = typeof import("@testing-library/react");
let rtl: Rtl;
let React: typeof import("react");
let ReactQuery: typeof import("@tanstack/react-query");
let PluginsPage: FunctionComponent;
let teardown: (() => unknown) | undefined;

// jsdom for the page tests only, set up as vitest's own jsdom environment does; the page's modules load after it.
beforeAll(async () => {
  const env = await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: "http://127.0.0.1:4310/app/plugins" } });
  teardown = () => env.teardown(globalThis);
  rtl = await import("@testing-library/react");
  React = await import("react");
  ReactQuery = await import("@tanstack/react-query");
  ({ PluginsPage } = (await import(/* @vite-ignore */ PAGE_MODULE)) as { PluginsPage: FunctionComponent });
});
afterAll(() => settleAndTeardownDom(teardown));
afterEach(() => rtl?.cleanup());

const PAGE: PluginsView = { as_of: "2026-11-15T00:00:00.000Z", csrf_token: TOKEN, mcp: [], skills: [], tools: [] };
const found = (o: Partial<ImportItem> & Pick<ImportItem, "kind" | "name">): ImportItem => ({ source: "claude", path: null, env_keys: [], header_keys: [], imported: false, refused: [], ...o });
const SCAN: PluginsImportView = {
  as_of: PAGE.as_of,
  items: [
    found({ kind: "skill", name: "review-helper", path: "/home/me/.claude/skills/review-helper/SKILL.md" }),
    found({ kind: "skill", name: "deploy", source: "codex", path: "/home/me/.codex/skills/deploy/SKILL.md", imported: true }),
    found({ kind: "mcp_server", name: "docs", env_keys: ["DOCS_TOKEN"] }),
    found({ kind: "mcp_server", name: "search", source: "codex", imported: true }),
    found({ kind: "mcp_server", name: "sneaky", refused: ["secret_file_access"] }),
  ],
  errors: [],
};

/**
 * The page over a fake fetch; returns the import posts it sent and each import read's token. `hold`: the POST answers
 * only once it settles. `after`: the list the page reads once a POST was sent (the rows the import stored).
 */
function page(view: PluginsView = PAGE, o: { hold?: Promise<void>; after?: PluginsView; scan?: PluginsImportView; results?: (i: { kind: string; source: string; name: string }) => Record<string, unknown> } = {}) {
  const posts: { url: string; init: RequestInit }[] = [];
  const reads: (string | undefined)[] = [];
  const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, init });
      if (url === "/api/v1/plugins/skills/apply") {
        const body = JSON.parse(String(init.body)) as { file_patterns: string[] };
        return body.file_patterns.length > 20 ? new Response(JSON.stringify({ error: "file_patterns has too many entries" }), { status: 400, headers: { "content-type": "application/json" } }) : reply({ outcome: "applied", name: "x", source: "claude", line: "applied" });
      }
      await o.hold;
      const items = JSON.parse(String(init.body)).items as { kind: string; source: string; name: string }[];
      return reply({ results: items.map((i) => ({ ...i, outcome: "stored", rules: [], line: `stored ${i.kind} ${i.name}`, ...o.results?.(i) })), errors: [] });
    }
    if (url === "/api/v1/plugins") return reply(posts.length > 0 && o.after ? o.after : view);
    if (url === PATH) {
      reads.push((init?.headers as Record<string, string> | undefined)?.["x-csrf-token"]);
      return reply(o.scan ?? SCAN);
    }
    return new Response("{}", { status: 404 });
  }));
  history.replaceState(null, "", "/app/plugins");
  const client = new ReactQuery.QueryClient({ defaultOptions: { queries: { retry: false } } });
  rtl.render(React.createElement(ReactQuery.QueryClientProvider, { client }, React.createElement(PluginsPage)));
  return { posts, reads };
}

/** Clicks Import once the page's read has brought its token (the button is off until then). */
async function openImport(): Promise<void> {
  const button = () => rtl.screen.getByRole("button", { name: "Import…" }) as HTMLButtonElement;
  await rtl.waitFor(() => expect(button().disabled).toBe(false));
  rtl.fireEvent.click(button());
}

const dialog = () => document.querySelector("dialog[data-dialog]") as HTMLElement;
const boxes = () => rtl.within(dialog()).queryAllByRole("checkbox") as HTMLInputElement[];

describe("Plugins page: Import", () => {
  /** The step counter line the dialog shows. */
  const eyebrow = () => rtl.within(dialog()).getByText(/^Import setup · \d of 4$/).textContent;
  // The footer's buttons: the header's close icon is named Close too.
  const click = (name: string) => rtl.fireEvent.click(rtl.within(dialog().querySelector("footer")!).getByRole("button", { name }));
  const tile = (key: string) => dialog().querySelector(`[data-import-tile="${key}"] dd`)!.textContent;
  /** Waits for the scan to land: the dialog's rows are in. */
  const ready = () => rtl.waitFor(() => expect(boxes().length).toBeGreaterThan(0));

  it("the Skills tab opens the dialog on step 1, the MCP and Tools tabs on step 2; each reads with the page's token", async () => {
    const s = page();
    const expected: Record<string, string> = { Skills: "Import setup · 1 of 4", MCP: "Import setup · 2 of 4", Tools: "Import setup · 2 of 4" };
    for (const tab of ["Skills", "MCP", "Tools"]) {
      rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: tab }));
      await openImport();
      await ready();
      expect(eyebrow()).toBe(expected[tab]);
      rtl.fireEvent.click(rtl.within(dialog()).getByRole("button", { name: "Close" }));
      await rtl.waitFor(() => expect(dialog()).toBeNull());
    }
    expect(s.reads.every((t) => t === TOKEN)).toBe(true);
  });

  it("a step shows one row per source with its count; an imported row is checked and off, and nothing is selected at the start", async () => {
    page();
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    const rows = [...dialog().querySelectorAll("[data-import-row]")];
    expect(rows.map((r) => r.textContent)).toEqual(["Skills · 1 foundClaude Code", "Skills · 0 foundCodex"]);
    const [claude, codex] = boxes();
    expect(claude!.checked).toBe(false);
    expect(claude!.disabled).toBe(false);
    expect(codex!.checked).toBe(true);
    expect(codex!.disabled).toBe(true);
    expect(rtl.within(dialog()).queryByRole("button", { name: "Back" })).toBeNull();
    // MCP servers: the refused one is not counted.
    click("Continue");
    expect(eyebrow()).toBe("Import setup · 2 of 4");
    expect([...dialog().querySelectorAll("[data-import-row]")].map((r) => r.textContent)).toEqual(["MCP servers · 1 foundClaude Code", "MCP servers · 0 foundCodex"]);
    click("Back");
    expect(eyebrow()).toBe("Import setup · 1 of 4");
  });

  it("the left panel shows the Gongbang mark and wordmark and the safety line", async () => {
    page();
    await openImport();
    await ready();
    expect(dialog().querySelector('[data-testid="brand-mark"]')).not.toBeNull();
    expect(dialog().textContent).toContain("Gongbang");
    expect(dialog().textContent).toContain("Your keys stay where they are");
  });

  it("Skip this step clears its selection and moves on; the review then has nothing to import", async () => {
    const s = page();
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Skip this step");
    click("Skip this step");
    expect(eyebrow()).toBe("Import setup · 3 of 4");
    expect(dialog().textContent).toContain("Selected: 0");
    expect((rtl.within(dialog()).getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    expect(s.posts).toHaveLength(0);
  });

  it("the review shows the ok notice and what was left out with its rules; Continue posts every selected item once, then the tiles count the results", async () => {
    let release!: () => void;
    const s = page(PAGE, { hold: new Promise<void>((r) => (release = r)) });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    expect(eyebrow()).toBe("Import setup · 3 of 4");
    expect(rtl.within(dialog()).getByText("Nothing is overwritten: only new things are added").closest("[data-tone]")!.getAttribute("data-tone")).toBe("ok");
    expect(rtl.within(dialog()).getByText("Not brought over")).toBeTruthy();
    expect(dialog().textContent).toContain("sneaky · Claude Code · Refused: secret_file_access");
    click("Continue");
    await rtl.waitFor(() => expect(s.posts).toHaveLength(1));
    expect((await rtl.within(dialog()).findByRole("button", { name: "Importing…" }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await rtl.waitFor(() => expect(eyebrow()).toBe("Import setup · 4 of 4"));
    expect(s.posts[0]!.url).toBe(PATH);
    expect((s.posts[0]!.init.headers as Record<string, string>)["x-csrf-token"]).toBe(TOKEN);
    expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({
      items: [{ kind: "skill", source: "claude", name: "review-helper" }, { kind: "mcp_server", source: "claude", name: "docs" }],
    });
    expect([tile("added"), tile("already"), tile("skipped")]).toEqual(["2", "0", "0"]);
    for (const label of ["Added", "Already here", "Skipped"]) expect(rtl.within(dialog()).getByText(label)).toBeTruthy();
    click("Close");
    await rtl.waitFor(() => expect(dialog()).toBeNull());
  });

  it("the review leaves out the Not brought over paragraph when the scan refused nothing", async () => {
    page(PAGE, { scan: { ...SCAN, items: SCAN.items.filter((i) => i.refused.length === 0) } });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    click("Skip this step");
    click("Skip this step");
    expect(eyebrow()).toBe("Import setup · 3 of 4");
    expect(rtl.within(dialog()).queryByText("Not brought over")).toBeNull();
  });

  it("a second import of the same items reports Added 0", async () => {
    page(PAGE, { results: () => ({ outcome: "already_added" }) });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    click("Skip this step");
    click("Continue");
    await rtl.waitFor(() => expect(eyebrow()).toBe("Import setup · 4 of 4"));
    expect([tile("added"), tile("already"), tile("skipped")]).toEqual(["0", "1", "0"]);
  });

  it("refused and not found results count as Skipped, updated ones as Added", async () => {
    page(PAGE, { results: (i) => ({ outcome: i.name === "review-helper" ? "refused" : i.name === "docs" ? "updated" : "not_found", rules: [] }) });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    await openImport();
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    click("Continue");
    await rtl.waitFor(() => expect(eyebrow()).toBe("Import setup · 4 of 4"));
    expect([tile("added"), tile("already"), tile("skipped")]).toEqual(["1", "0", "1"]);
  });

  it("the stored rows show on the tab at once, marked New with the summary notice; a tab change clears both", async () => {
    const skill = { name: "review-helper", folder: "/home/me/.claude/skills", description: null, roles: [], last_used: null, source: "claude" as const, path: "/home/me/.claude/skills/review-helper/SKILL.md", state: "ok" as const };
    page(PAGE, { after: { ...PAGE, skills: [skill] } });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    expect(await rtl.screen.findByText(/No skill yet/)).toBeTruthy();
    await openImport();
    await ready();
    rtl.fireEvent.click(boxes()[0]!);
    click("Continue");
    click("Skip this step");
    click("Continue");
    const table = await rtl.screen.findByRole("region", { name: "Skills" });
    // The dialog stayed open while the empty tab filled.
    expect(dialog()).not.toBeNull();
    const row = table.querySelector("section")!;
    expect(row.querySelector("[data-new]")).not.toBeNull();
    expect(row.textContent).toContain("Claude Code");
    expect(row.textContent).toContain(skill.path);
    const notice = () => rtl.screen.queryByText("Imported 1; 0 already added.", { ignore: "[data-toast], script, style" });
    expect(notice()).not.toBeNull();
    click("Close");
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "MCP" }));
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
    const again = await rtl.screen.findByRole("region", { name: "Skills" });
    expect(again.querySelector("[data-new]")).toBeNull();
    expect(notice()).toBeNull();
  });

  describe("where an imported skill applies", () => {
    const SKILL = { name: "review-helper", folder: "/home/me/.claude/skills", description: null, roles: [], last_used: null, source: "claude" as const, path: "/home/me/.claude/skills/review-helper/SKILL.md", state: "ok" as const };
    const applyDialog = () => rtl.screen.getByRole("dialog");
    const applyBoxes = () => rtl.within(applyDialog()).getAllByRole("checkbox") as HTMLInputElement[];
    const facts = () => rtl.screen.getByRole("region", { name: "Skills" }).querySelector("[data-skill-applies]")!.textContent;

    it("a row shows its stored run kinds and file patterns, or none for each that is empty", async () => {
      page({ ...PAGE, skills: [{ ...SKILL, run_kinds: ["implement", "review"], file_patterns: [] }] });
      rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
      await rtl.screen.findByRole("region", { name: "Skills" });
      expect(facts()).toBe("Run kinds: implement, review · File patterns: none");
    });

    it("a skill never chosen shows none and none", async () => {
      page({ ...PAGE, skills: [SKILL] });
      rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
      await rtl.screen.findByRole("region", { name: "Skills" });
      expect(facts()).toBe("Run kinds: none · File patterns: none");
    });

    it("the ⋯ menu opens a dialog with one checkbox per run kind; Save posts the chosen kinds and the split patterns through the apply route", async () => {
      const s = page({ ...PAGE, skills: [{ ...SKILL, run_kinds: ["triage"], file_patterns: ["src/**"] }] });
      rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
      await rtl.screen.findByRole("region", { name: "Skills" });
      await rtl.waitFor(() => expect((rtl.screen.getByRole("button", { name: "Actions for review-helper" }) as HTMLButtonElement).disabled).toBe(false));
      rtl.fireEvent.click(rtl.screen.getByRole("button", { name: "Actions for review-helper" }));
      rtl.fireEvent.click(await rtl.screen.findByRole("menuitem", { name: "Where it applies" }));
      expect(applyBoxes().map((b) => [b.parentElement!.parentElement!.textContent, b.checked])).toEqual([
        ["triage", true], ["implement", false], ["review", false], ["update", false], ["resolve", false], ["manual", false],
      ]);
      rtl.fireEvent.click(applyBoxes()[2]!);
      rtl.fireEvent.change(rtl.within(applyDialog()).getByLabelText("File patterns"), { target: { value: " src/**, ,docs/*.md " } });
      rtl.fireEvent.click(rtl.within(applyDialog()).getByRole("button", { name: "Save" }));
      await rtl.waitFor(() => expect(s.posts).toHaveLength(1));
      expect(s.posts[0]!.url).toBe("/api/v1/plugins/skills/apply");
      expect(JSON.parse(String(s.posts[0]!.init.body))).toEqual({ source: "claude", path: SKILL.path, run_kinds: ["triage", "review"], file_patterns: ["src/**", "docs/*.md"] });
      await rtl.waitFor(() => expect(rtl.screen.queryByRole("dialog")).toBeNull());
      expect(rtl.screen.queryByText("Saved where review-helper applies.", { ignore: "[data-toast], script, style" })).not.toBeNull();
    });

    it("a server error stays in the dialog", async () => {
      page({ ...PAGE, skills: [SKILL] });
      rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Skills" }));
      await rtl.screen.findByRole("region", { name: "Skills" });
      await rtl.waitFor(() => expect((rtl.screen.getByRole("button", { name: "Actions for review-helper" }) as HTMLButtonElement).disabled).toBe(false));
      rtl.fireEvent.click(rtl.screen.getByRole("button", { name: "Actions for review-helper" }));
      rtl.fireEvent.click(await rtl.screen.findByRole("menuitem", { name: "Where it applies" }));
      rtl.fireEvent.change(rtl.within(applyDialog()).getByLabelText("File patterns"), { target: { value: Array.from({ length: 21 }, (_, i) => `a${i}`).join(",") } });
      rtl.fireEvent.click(rtl.within(applyDialog()).getByRole("button", { name: "Save" }));
      expect(await rtl.within(applyDialog()).findByText("file_patterns has too many entries")).toBeTruthy();
    });
  });

  it("the Tools tab labels an imported MCP server's tools with origin MCP and has no approve or revoke control", async () => {
    const tool = (name: string, description: string) => ({ name, description, read_only: false, origin: "mcp", roles: [], last_used: null }) as unknown as PluginsView["tools"][number];
    page({ ...PAGE, tools: [tool("mcp:docs:search", "From MCP server docs"), tool("mcp:remote", "Couldn't start remote")] });
    rtl.fireEvent.click(rtl.screen.getByRole("tab", { name: "Tools" }));
    const table = await rtl.screen.findByRole("region", { name: "Tools" });
    const rows = [...table.querySelectorAll("section")];
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("mcp:docs:search"), expect.stringContaining("Couldn't start remote")]);
    for (const r of rows) expect(r.textContent).toContain("MCP");
    expect(rtl.within(table).queryByRole("button", { name: /Approve|Revoke/ })).toBeNull();
  });

  it("without the page's token the Import button is off with the page's off text as its title, no notice shows and no status names a CLI command", async () => {
    page({ ...PAGE, csrf_token: null });
    const button = () => rtl.screen.getByRole("button", { name: "Import…" }) as HTMLButtonElement;
    await rtl.waitFor(() => expect(button().disabled).toBe(true));
    expect(button().getAttribute("title")).toBe("This server cannot change plugins from the page.");
    expect(document.body.textContent).not.toContain("Import is not available in the dashboard yet");
    for (const status of rtl.screen.queryAllByRole("status")) expect(status.textContent ?? "").not.toMatch(/factory |npm run|in a terminal/);
  });
});

describe("Settings › General: Import setup", () => {
  it("has an Import setup card whose button opens the dialog on step 1 with the settings token", async () => {
    const reads: (string | undefined)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== PATH) return new Response("{}", { status: 404 });
      reads.push((init?.headers as Record<string, string> | undefined)?.["x-csrf-token"]);
      return new Response(JSON.stringify(SCAN), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const { GeneralTab } = (await import(/* @vite-ignore */ GENERAL_MODULE)) as { GeneralTab: FunctionComponent<{ view: unknown }> };
    const view = { as_of: PAGE.as_of, csrf_token: "settings-token", repo: "o/r", project: null, project_keys: [], keys: [], pr_only: [], ignored: [], history: [] };
    const client = new ReactQuery.QueryClient({ defaultOptions: { queries: { retry: false } } });
    rtl.render(React.createElement(ReactQuery.QueryClientProvider, { client }, React.createElement(GeneralTab, { view })));
    expect(rtl.screen.getByRole("region", { name: "Import setup" })).toBeTruthy();
    rtl.fireEvent.click(rtl.screen.getByRole("button", { name: "Import setup…" }));
    await rtl.waitFor(() => expect(boxes().length).toBeGreaterThan(0));
    expect(rtl.within(dialog()).getByText("Import setup · 1 of 4")).toBeTruthy();
    expect(reads).toEqual(["settings-token"]);
  });
});
