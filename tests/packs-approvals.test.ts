import { OwnerAuth } from "../src/core/authorize.js";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import * as childProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import packCommand from "../src/cli/handlers/pack/pack.command.js";
import { Plugins } from "../src/plugin-set.js";
import { PackEntriesStore, canonicalJson, descriptionHash, readPointer } from "../src/packs/pack-entries.store.js";
import { serverDescriptor } from "../src/import/mcp-servers.js";
import { discoverMigrations } from "../src/state/index.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { issue, newStore, system } from "./helpers/store.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeRunner, FakeSandbox, MemoryStorage } from "./helpers/fakes/runner.js";
import { cleanScanner, config as fakeConfig, prompts as fakePrompts, silent, triageSpec } from "./helpers/fakes/config.js";
import type { AuthAction, AuthDecision, AuthProvider, AuthResource, Principal } from "../src/shared/auth-provider.js";
import { toolGrantsConfig } from "../src/core/config.js"; import { type FactoryConfig } from "../src/shared/config-types.js";
import { PR_ONLY_KEYS } from "../src/core/settings.js";
import { ROLE_ACTIONS as IDENTITY_ROLE_ACTIONS } from "../src/identity/index.js";
import { type ApprovalRequest, PackApprovalsStore, approvalLine, changeApproval } from "../src/packs/pack-approvals.store.js";
import { PACK_TOOL_REFUSED, checkPackGrants, packMcpServer } from "../src/packs/pack-grants.js";
import { loadSettingCatalog } from "../src/runtime/index.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { writePackApproval } from "../src/ui/packs-api.js";
import { Worker } from "../src/worker/index.js";
import { buildClaudeArgs } from "../src/impl/runner/claude-code-runner.js";
import type { AgentRunner } from "../src/shared/agent-runner.js";
import type { UserId, WorkerId } from "../src/shared/types.js";
import { fixture, load, loadError, temp, write } from "./helpers/git-fixture.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// Every way to start a process, as pass-through spies: the pack add must call none of them (the fake process runner).
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const spy = <F extends (...a: never[]) => unknown>(f: F) => {
    const s = vi.fn(f);
    // promisify(execFile) keeps its { stdout, stderr } form.
    const custom = (f as unknown as Record<symbol, unknown>)[promisify.custom];
    if (custom) Object.defineProperty(s, promisify.custom, { value: custom });
    return s;
  };
  return {
    ...real,
    spawn: spy(real.spawn), spawnSync: spy(real.spawnSync), exec: spy(real.exec), execSync: spy(real.execSync),
    execFile: spy(real.execFile), execFileSync: spy(real.execFileSync), fork: spy(real.fork),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("packs: approvals, the pin and the grant check", () => {
  const ME = "local:me@example.com" as UserId;
  const READER = { name: "docs-reader", description: "Reads the team docs.", read_only: true };
  const TRACKER = { name: "issue-tracker", description: "Reads issues from the tracker.", credential: "TRACKER_TOKEN", read_only: true };
  const GRANT = "pack:tool:docs-reader";

  /** A fake AuthProvider: allows or refuses every call, and records each one. */
  class FakeToolAuth implements AuthProvider {
    calls: { user_id: string; action: AuthAction; resource: AuthResource }[] = [];
    constructor(private readonly allow: boolean) {}
    async resolve(): Promise<null> {
      return null;
    }
    async authorize(p: Principal, action: AuthAction, resource: AuthResource): Promise<AuthDecision> {
      this.calls.push({ user_id: p.user_id, action, resource });
      return this.allow ? { allow: true } : { allow: false, reason: "no_role" };
    }
  }

  async function open() {
    const clock = new FakeClock(new Date("2026-11-11T16:00:00.000Z"));
    const { store } = await newStore(clock);
    const now = () => clock.now().toISOString();
    const entries = new PackEntriesStore(store.db, now);
    const approvals = new PackApprovalsStore(store.db, now);
    /** Stores `descriptor` as a pending tool (or `kind`), as `pack add` would; returns its description_hash. */
    const add = async (descriptor: Record<string, unknown>, kind: "tool" | "mcp_server" = "tool") => {
      const canonical = canonicalJson(descriptor as never);
      const description_hash = createHash("sha256").update(canonical).digest("hex");
      const credential_name = typeof descriptor.credential === "string" ? descriptor.credential : null;
      await entries.insert({ kind, name: String(descriptor.name), description_hash, module_hash: null, descriptor: canonical, credential_name, added_by: ME });
      clock.advance(1000);
      return description_hash;
    };
    const change = (auth: AuthProvider, r: ApprovalRequest) => changeApproval({ auth, entries, approvals, user_id: ME }, r);
    const rows = () => store.db.all("SELECT kind, name, description_hash, action, user_id, at FROM ext_packs_approvals ORDER BY seq");
    const check = (grants: readonly string[], auto = false) => checkPackGrants(store.db, grants, auto);
    return { clock, store, entries, approvals, add, change, rows, check };
  }

  let items = 0;
  /**
   * One triage run of a new item through a Worker with `grants` for triage; the run as stored, and the fake runner and
   * broker. `caps`: what the runner can do (default: expose tools, run pack MCP servers).
   */
  async function runWith(
    s: Awaited<ReturnType<typeof open>>,
    grants: readonly string[],
    extra: Partial<FactoryConfig> = {},
    caps: Pick<AgentRunner, "exposes_tools" | "runs_mcp_servers"> = { exposes_tools: true, runs_mcp_servers: true },
  ) {
    items += 1;
    const { item } = await s.store.createWorkItem(issue(items), system, { enqueue: { kind: "triage", idempotency_key: `t-${items}` } });
    const runner = Object.assign(new FakeRunner({ triage: () => ({ output: triageSpec }) }), caps);
    const broker = new FakeBroker();
    const worker = new Worker({
      id: "w1" as WorkerId, store: s.store, sandbox: new FakeSandbox(), runner, broker, storage: new MemoryStorage(), clock: s.clock,
      config: { ...fakeConfig, tool_grants: { triage: grants }, ...extra }, prompts: fakePrompts, log: silent, scanner: cleanScanner, toolEnv: {}, awake: new NoKeepAwake(),
    });
    await requestThenTick(s.store, s.clock, () => worker.tick());
    const [run] = await s.store.listRuns(item.id);
    return { run: run!, runner, broker };
  }

  it("a granted but unapproved entry is refused, an approved but ungranted one is never listed, and both joins the broker tools", async () => {
    const s = await open();
    const hash = await s.add(READER);
    expect(await s.check(["test.read_note", GRANT])).toEqual({ broker: ["test.read_note"], mcp_servers: [], refused: [{ grant: GRANT, reason: "not_approved" }] });
    expect(await s.change(new FakeToolAuth(true), { action: "approve", kind: "tool", name: "docs-reader" })).toMatchObject({ ok: true, ref: { description_hash: hash } });
    expect(await s.check(["test.read_note"])).toEqual({ broker: ["test.read_note"], mcp_servers: [], refused: [] });
    expect(await s.check([GRANT])).toEqual({ broker: [GRANT], mcp_servers: [], refused: [] });
    expect(await s.check(["pack:tool:missing"])).toEqual({ broker: [], mcp_servers: [], refused: [{ grant: "pack:tool:missing", reason: "no_entry" }] });
  });

  it("an approved, granted tool reaches the agent's tool grants", async () => {
    const s = await open();
    await s.add(READER);
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "tool", name: "docs-reader" });
    const { runner } = await runWith(s, ["test.read_note", GRANT]);
    expect(runner.specs.map((spec) => spec.tool_grants)).toEqual([["test.read_note", GRANT]]);
  });

  /** A stdio MCP server with no credential, as a pack's `mcp_servers/<file>.json` holds it. */
  const DOCS = { name: "docs-search", description: "Searches the team docs.", command: "node", args: ["server.js", "--read-only"] };
  const DOCS_GRANT = "pack:mcp_server:docs-search";
  const starters = [childProcess.spawn, childProcess.spawnSync, childProcess.exec, childProcess.execSync, childProcess.execFile, childProcess.execFileSync, childProcess.fork];
  const startsCounted = () => {
    for (const f of starters) vi.mocked(f).mockClear();
    return () => starters.map((f) => vi.mocked(f).mock.calls.length);
  };

  it("an approved, granted MCP server with no credential reaches the agent's spec as its descriptor's command and args", async () => {
    const s = await open();
    await s.add(DOCS, "mcp_server");
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    expect(await s.check([DOCS_GRANT])).toEqual({ broker: [], mcp_servers: [{ name: "docs-search", command: "node", args: ["server.js", "--read-only"] }], refused: [] });
    const { run, runner } = await runWith(s, ["test.read_note", DOCS_GRANT]);
    expect(run.outcome).toMatchObject({ status: "succeeded" });
    expect(runner.specs.map((spec) => [spec.tool_grants, spec.mcp_servers])).toEqual([[["test.read_note"], [{ name: "docs-search", command: "node", args: ["server.js", "--read-only"] }]]]);
  });

  it("an approved MCP server no run kind grants is in no spec and no --mcp-config", async () => {
    const s = await open();
    await s.add(DOCS, "mcp_server");
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    for (const grants of [[], ["test.read_note"]]) {
      const { runner } = await runWith(s, grants);
      const [spec] = runner.specs;
      expect(spec?.mcp_servers).toEqual([]);
      const args = buildClaudeArgs(spec!, "haiku");
      expect(args.join(" ")).not.toContain("docs-search");
      expect(args).not.toContain("--mcp-config");
    }
  });

  it("an approved MCP server that names a credential is refused with not_started: no agent, no process, no tool call", async () => {
    const s = await open();
    await s.add({ ...DOCS, credential: "DOCS_TOKEN" }, "mcp_server");
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    const starts = startsCounted();
    const { run, runner, broker } = await runWith(s, [DOCS_GRANT]);
    expect(run.outcome).toMatchObject({ status: "failed", error_code: PACK_TOOL_REFUSED, detail: `pack tools refused: ${DOCS_GRANT} not_started` });
    expect(runner.specs).toEqual([]);
    expect(starts()).toEqual(starters.map(() => 0));
    expect([broker.calls, broker.preflights, broker.stores]).toEqual([[], [], []]);
  });

  it("only a stdio descriptor with a command and string args, and no credential, starts", () => {
    const entry = (descriptor: Record<string, unknown>, credential_name: string | null = null) => packMcpServer({ name: "d", credential_name, descriptor: descriptor as never });
    expect(entry({ command: "node" })).toEqual({ name: "d", command: "node", args: [] });
    expect(entry({ type: "stdio", command: "node", args: ["a"], env: { X: "1" } })).toEqual({ name: "d", command: "node", args: ["a"] });
    for (const bad of [{}, { command: "" }, { command: "node", args: [1] }, { command: "node", args: "a" }, { type: "http", command: "node" }, { type: "sse", url: "https://x" }]) {
      expect(entry(bad)).toBeNull();
    }
    expect(entry({ command: "node" }, "DOCS_TOKEN")).toBeNull();
  });

  it("a runner that cannot run MCP servers refuses a granted, approved one with not_started before its agent starts", async () => {
    const s = await open();
    await s.add(DOCS, "mcp_server");
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    const starts = startsCounted();
    const { run, runner } = await runWith(s, [DOCS_GRANT], {}, { exposes_tools: true });
    expect(run.outcome).toMatchObject({ status: "failed", error_code: PACK_TOOL_REFUSED, detail: `pack tools refused: ${DOCS_GRANT} not_started` });
    expect(runner.specs).toEqual([]);
    expect(starts()).toEqual(starters.map(() => 0));
  });

  it("an MCP server whose description changed is refused for the next run with not_approved until the owner approves the new hash", async () => {
    const s = await open();
    const first = await s.add(DOCS, "mcp_server");
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    expect((await runWith(s, [DOCS_GRANT])).run.outcome).toMatchObject({ status: "succeeded" });
    const second = await s.add({ ...DOCS, description: "Searches and edits the team docs." }, "mcp_server");
    expect(second).not.toBe(first);
    const next = await runWith(s, [DOCS_GRANT]);
    expect(next.run.outcome).toMatchObject({ status: "failed", error_code: PACK_TOOL_REFUSED, detail: `pack tools refused: ${DOCS_GRANT} not_approved` });
    expect(next.runner.specs).toEqual([]);
    // Approving the old hash again changes nothing; the run after that is still refused.
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search", hash: first.slice(0, 12) });
    expect((await runWith(s, [DOCS_GRANT])).run.outcome).toMatchObject({ status: "failed", detail: `pack tools refused: ${DOCS_GRANT} not_approved` });
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "mcp_server", name: "docs-search" });
    const after = await runWith(s, [DOCS_GRANT]);
    expect(after.run.outcome).toMatchObject({ status: "succeeded" });
    expect(after.runner.specs.map((spec) => spec.mcp_servers?.map((m) => m.name))).toEqual([["docs-search"]]);
  });

  it("a changed description turns the name off until the owner approves the new hash; the next run is refused", async () => {
    const s = await open();
    const first = await s.add(READER);
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "tool", name: "docs-reader" });
    expect(await s.check([GRANT])).toEqual({ broker: [GRANT], mcp_servers: [], refused: [] });
    const second = await s.add({ ...READER, description: "Reads and edits the team docs." });
    expect(second).not.toBe(first);
    expect((await s.check([GRANT])).refused).toEqual([{ grant: GRANT, reason: "not_approved" }]);
    const { run, runner } = await runWith(s, [GRANT]);
    expect(run.outcome).toMatchObject({ status: "failed", error_code: PACK_TOOL_REFUSED, detail: `pack tools refused: ${GRANT} not_approved` });
    expect(runner.specs).toEqual([]);
    // Approving the old hash again changes nothing; approving the new one turns the name back on.
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "tool", name: "docs-reader", hash: first.slice(0, 12) });
    expect((await s.check([GRANT])).refused).toEqual([{ grant: GRANT, reason: "not_approved" }]);
    await s.change(new FakeToolAuth(true), { action: "approve", kind: "tool", name: "docs-reader" });
    expect(await s.check([GRANT])).toEqual({ broker: [GRANT], mcp_servers: [], refused: [] });
  });

  it("the setting packs.auto_approve_read_only is a review-only worker boolean, default false, and off unless the config says true", async () => {
    const setting = (await loadSettingCatalog()).get("packs.auto_approve_read_only");
    expect(setting).toMatchObject({ owner: "worker", type: "boolean", default: false, changed_by: "review", applies: null });
    expect(PR_ONLY_KEYS).toContain("packs.auto_approve_read_only");
    expect((await load(fixture().codeRoot)).config.packs_auto_approve_read_only).toBeUndefined();
    expect((await load(fixture({ packs: { auto_approve_read_only: true } }).codeRoot)).config.packs_auto_approve_read_only).toBe(true);
    expect((await loadError(fixture({ packs: { auto_approve_read_only: "yes" } }).codeRoot)).message).toContain("packs.auto_approve_read_only must be true or false");
  });

  it("with the setting on, only a read-only entry with no credential is auto-approved", async () => {
    const s = await open();
    await s.add(READER);
    await s.add(TRACKER);
    await s.add({ name: "writer", description: "Writes docs." });
    await s.add({ name: "not-read-only", description: "Reads docs.", read_only: "true" });
    const grants = [GRANT, "pack:tool:issue-tracker", "pack:tool:writer", "pack:tool:not-read-only"];
    expect(await s.check(grants, true)).toEqual({ broker: [GRANT], mcp_servers: [], refused: grants.slice(1).map((grant) => ({ grant, reason: "not_approved" })) });
    // Off (the default): none is auto-approved, and no row was written either way.
    expect((await s.check(grants, false)).refused.map((r) => r.reason)).toEqual(["not_approved", "not_approved", "not_approved", "not_approved"]);
    expect(await s.rows()).toEqual([]);
    expect((await runWith(s, [GRANT], { packs_auto_approve_read_only: true })).runner.specs.map((spec) => spec.tool_grants)).toEqual([[GRANT]]);
  });

  it("an approve or revoke goes through AuthProvider.authorize with approve_tool and writes one row with the user ID and hash; a refused one writes nothing", async () => {
    const s = await open();
    const hash = await s.add(READER);
    const refused = new FakeToolAuth(false);
    const r = await s.change(refused, { action: "approve", kind: "tool", name: "docs-reader" });
    expect(r).toEqual({ ok: false, refusal: "not_allowed", reason: "approve needs approve_tool: no_role" });
    expect(refused.calls).toEqual([{ user_id: ME, action: "approve_tool", resource: { kind: "tool", id: GRANT } }]);
    expect(await s.rows()).toEqual([]);
    const allowed = new FakeToolAuth(true);
    expect(approvalLine({ action: "approve", kind: "tool", name: "docs-reader" }, await s.change(allowed, { action: "approve", kind: "tool", name: "docs-reader" })))
      .toBe(`approved tool docs-reader (description_hash ${hash.slice(0, 12)})`);
    s.clock.advance(1000);
    await s.change(allowed, { action: "revoke", kind: "tool", name: "docs-reader" });
    expect(await s.rows()).toEqual([
      { kind: "tool", name: "docs-reader", description_hash: hash, action: "approve", user_id: ME, at: "2026-11-11T16:00:01.000Z" },
      { kind: "tool", name: "docs-reader", description_hash: hash, action: "revoke", user_id: ME, at: "2026-11-11T16:00:02.000Z" },
    ]);
    expect((await s.check([GRANT])).refused).toEqual([{ grant: GRANT, reason: "not_approved" }]);
    // An unknown entry or hash: refused after the check, nothing written.
    expect(await s.change(allowed, { action: "approve", kind: "tool", name: "nope" })).toMatchObject({ ok: false, refusal: "no_entry" });
    expect(await s.change(allowed, { action: "approve", kind: "tool", name: "docs-reader", hash: "zz" })).toMatchObject({ ok: false, refusal: "no_entry" });
    expect(await s.change(allowed, { action: "approve", kind: "server", name: "docs-reader" })).toMatchObject({ ok: false, refusal: "no_entry" });
    expect(await s.rows()).toHaveLength(2);
  });

  it("approve_tool takes the owner check: the owner is allowed, another local user and anonymous are not_owner", async () => {
    const { store } = await newStore();
    const auth = new OwnerAuth(store);
    const ask = (user_id: string) => auth.authorize({ user_id: user_id as UserId }, "approve_tool", { kind: "tool", id: GRANT });
    expect(await ask("local:anonymous")).toEqual({ allow: false, reason: "not_owner" });
    // Solo: the first local identity becomes the owner with no setup.
    expect(await ask(ME)).toEqual({ allow: true });
    expect(await ask("local:other")).toEqual({ allow: false, reason: "not_owner" });
    // One owner: another local user is allowed nothing else either.
    expect(await auth.authorize({ user_id: "local:other" as UserId }, "approve_spec", { kind: "tool", id: GRANT })).toEqual({ allow: false, reason: "not_owner" });
    expect(IDENTITY_ROLE_ACTIONS.owner).toContain("approve_tool");
    expect(IDENTITY_ROLE_ACTIONS.approver).not.toContain("approve_tool");
    expect(IDENTITY_ROLE_ACTIONS.requester).not.toContain("approve_tool");
  });

  it("factory pack approve acts as the CLI identity through the local owner check: the row stores its user ID", async () => {
    const f = fixture({ cli_user: ME });
    const path = temp("sf-pack-approve-");
    write(join(path, "tools", "reader.json"), JSON.stringify(READER));
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    vi.spyOn(console, "error").mockImplementation((line: string) => void out.push(line));
    try {
      const ctx = { name: "pack", usage: "", wiring: buildCliWiring(), load: () => load(f.codeRoot) };
      expect(await packCommand.run(["add", path], ctx)).toBe(0);
      expect(await packCommand.run(["approve", "tool", "docs-reader"], ctx)).toBe(0);
      expect(out[1]).toMatch(/^approved tool docs-reader \(description_hash [0-9a-f]{12}\)$/);
      expect(await packCommand.run(["approve", "tool"], ctx)).toBe(1);
      // Another identity is not the owner: refused, nothing written.
      write(join(f.codeRoot, "factory.config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(f.codeRoot, "factory.config.json"), "utf8")), cli_user: "local:other" }));
      expect(await packCommand.run(["revoke", "tool", "docs-reader"], ctx)).toBe(1);
      expect(out.at(-1)).toBe("refused: revoke needs approve_tool: not_owner");
    } finally {
      vi.restoreAllMocks();
    }
    const loaded = await load(f.codeRoot);
    const p = new Plugins(loaded);
    const store = await p.store(await p.secrets(), await p.clock());
    try {
      const rows = await (store as unknown as { db: { all(sql: string): Promise<Record<string, unknown>[]> } }).db.all("SELECT name, action, user_id FROM ext_packs_approvals");
      expect(rows).toEqual([{ name: "docs-reader", action: "approve", user_id: ME }]);
    } finally {
      await store.close();
    }
  });

  it("the dashboard's approve action writes the same row as the page's user, and a refused one writes nothing", async () => {
    const s = await open();
    const hash = await s.add(READER);
    const pauses = (auth: AuthProvider): UiPauses => ({ principal: async () => ME, authorize: async () => ({ allow: true }), csrfToken: "t", log: silent, auth });
    const d = { store: s.store, clock: s.clock } as unknown as PauseDeps;
    const body = { action: "approve", kind: "tool", name: "docs-reader", description_hash: hash.slice(0, 12) };
    expect(await writePackApproval(d, pauses(new FakeToolAuth(false)), body)).toMatchObject({ status: 403 });
    expect(await s.rows()).toEqual([]);
    expect(await writePackApproval(d, pauses(new FakeToolAuth(true)), { ...body, action: "nope" })).toMatchObject({ status: 400 });
    expect(await writePackApproval(d, pauses(new FakeToolAuth(true)), body)).toMatchObject({ status: 200, value: { kind: "tool", name: "docs-reader", description_hash: hash, action: "approve" } });
    expect(await s.rows()).toEqual([expect.objectContaining({ description_hash: hash, action: "approve", user_id: ME })]);
  });

  it("tool_grants takes a pack entry name without the broker listing it, and refuses a malformed one", () => {
    const broker = new FakeBroker();
    expect(toolGrantsConfig({ triage: [GRANT, "pack:mcp_server:docs"] }, broker)).toEqual({ triage: [GRANT, "pack:mcp_server:docs"] });
    expect(() => toolGrantsConfig({ triage: ["pack:server:docs"] }, broker)).toThrow(/pack:tool:<name> or pack:mcp_server:<name>/);
  });

  it("the approvals migration is additive, names ext_packs_approvals and is found by discovery", async () => {
    const m = (await discoverMigrations()).find((x) => x.id === "20261111T1600-state-ext-packs-approvals");
    expect(m).toMatchObject({ change: "additive", tables: ["ext_packs_approvals"], component: "state" });
    const { store } = await newStore();
    await m!.up({ dialect: "sqlite", run: (sql, p) => store.db.run(sql, p), all: (sql, p) => store.db.all(sql, p) });
    expect(await store.db.all("SELECT * FROM ext_packs_approvals")).toEqual([]);
  });
});

describe("packs: imported MCP servers are pointers read from their source file", () => {
  const ME = "local:me@example.com" as UserId;
  const GRANT = "pack:mcp_server:docs";
  const SECRET = "SENTINEL-pointer-env-41ab";

  /** A ~/.claude.json holding `servers` as its mcpServers, a store, and the pointer helpers. */
  async function open(servers: Record<string, unknown>) {
    const clock = new FakeClock(new Date("2026-11-16T09:00:00.000Z"));
    const { store } = await newStore(clock);
    const now = () => clock.now().toISOString();
    const file = join(temp("sf-pointer-"), ".claude.json");
    const write = (s: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ mcpServers: s }));
    write(servers);
    const entries = new PackEntriesStore(store.db, now);
    const approvals = new PackApprovalsStore(store.db, now);
    /** Stores the pointer to `key` with the hash its entry has now, as the import does. */
    const point = async (key = "docs") => {
      const live = await readPointer({ source: "claude", file, key });
      clock.advance(1000);
      return entries.storePointer({ source: "claude", file, key, description_hash: live!.description_hash, added_by: ME }, false);
    };
    const approve = async (name = "docs") => approvals.record((await entries.current("mcp_server", name))!, "approve", ME);
    const check = () => checkPackGrants(store.db, [GRANT], false);
    const row = async () => (await store.db.all("SELECT * FROM ext_packs_entries WHERE source_key = 'docs'"))[0]!;
    return { clock, store, file, write, entries, approvals, point, approve, check, row };
  }

  const DOCS = { command: "docs-mcp", args: ["--stdio"], env: { DOCS_TOKEN: SECRET }, url: "https://x.example.com/mcp?key=v" };

  it("stores only the source file, the server key and a SHA-256 of the allow-listed descriptor: no command, args, env or URL", async () => {
    const s = await open({ docs: DOCS });
    expect(await s.point()).toEqual({ outcome: "stored", name: "docs" });
    const row = await s.row();
    expect(row).toMatchObject({ kind: "mcp_server", name: "docs", descriptor: null, source: "claude", source_file: s.file, source_key: "docs", status: "pending", module_hash: null });
    expect(row.description_hash).toBe(descriptionHash(serverDescriptor("claude", "docs", DOCS)));
    const text = JSON.stringify(await s.store.db.all("SELECT * FROM ext_packs_entries"));
    for (const copy of ["docs-mcp", "--stdio", "DOCS_TOKEN", SECRET, "x.example.com"]) expect(text).not.toContain(copy);
    // No env or header value is hashed: other values under the same keys give the same hash.
    const hashOf = (raw: Record<string, unknown>) => descriptionHash(serverDescriptor("claude", "docs", raw));
    expect(hashOf({ ...DOCS, env: { DOCS_TOKEN: "other" } })).toBe(row.description_hash);
    expect(hashOf({ ...DOCS, headers: { Authorization: "Bearer one" } })).toBe(hashOf({ ...DOCS, headers: { Authorization: "Bearer two" } }));
  });

  it("the grant check reads the descriptor from the source file when the server is used", async () => {
    const s = await open({ docs: { command: "docs-mcp", args: ["--stdio"] } });
    await s.point();
    await s.approve();
    expect(await s.check()).toEqual({ broker: [], mcp_servers: [{ name: "docs", command: "docs-mcp", args: ["--stdio"] }], refused: [] });
    // Only the file changes: the run sees it, and the stored row still holds no descriptor.
    s.write({ docs: { command: "docs-mcp", args: ["--stdio"], env: { NEW_KEY: "v" } } });
    expect(await s.check()).toEqual({ broker: [], mcp_servers: [], refused: [{ grant: GRANT, reason: "not_approved" }] });
  });

  it("a changed entry is pending again: the old hash's approval no longer applies, also after the import updates the row", async () => {
    const s = await open({ docs: { command: "docs-mcp" } });
    await s.point();
    await s.approve();
    const before = await s.row();
    s.write({ docs: { command: "docs-mcp-v2" } });
    expect((await s.entries.current("mcp_server", "docs"))!.imported).toMatchObject({ state: "changed" });
    expect((await s.check()).refused).toEqual([{ grant: GRANT, reason: "not_approved" }]);
    expect(await s.point()).toEqual({ outcome: "updated", name: "docs" });
    const after = await s.row();
    expect(after).toMatchObject({ id: before.id, status: "pending", descriptor: null, created_at: before.created_at });
    expect(after.description_hash).not.toBe(before.description_hash);
    expect(await s.approvals.approved((await s.entries.current("mcp_server", "docs"))!)).toBe(false);
    expect((await s.check()).refused).toEqual([{ grant: GRANT, reason: "not_approved" }]);
    // Approving the new hash lets it run with the file's descriptor.
    await s.approve();
    expect((await s.check()).mcp_servers).toEqual([{ name: "docs", command: "docs-mcp-v2", args: [] }]);
  });

  it("an entry that leaves its source file is missing: nothing runs it", async () => {
    const s = await open({ docs: { command: "docs-mcp" }, other: { command: "o" } });
    await s.point();
    await s.approve();
    s.write({ other: { command: "o" } });
    expect((await s.entries.current("mcp_server", "docs"))!.imported).toMatchObject({ state: "missing" });
    expect(await s.check()).toEqual({ broker: [], mcp_servers: [], refused: [{ grant: GRANT, reason: "missing" }] });
    rmSync(s.file);
    expect((await s.check()).refused).toEqual([{ grant: GRANT, reason: "missing" }]);
  });

  it("names a server by its key, adding the source label only when another source holds the same key", async () => {
    const s = await open({ docs: { command: "d" } });
    expect(await s.point()).toMatchObject({ name: "docs" });
    const other = join(temp("sf-pointer-codex-"), "config.toml");
    writeFileSync(other, `[mcp_servers.docs]\ncommand = "d2"\n`);
    const live = await readPointer({ source: "codex", file: other, key: "docs" });
    expect(await s.entries.storePointer({ source: "codex", file: other, key: "docs", description_hash: live!.description_hash, added_by: ME }, false)).toEqual({ outcome: "stored", name: "docs@codex" });
    expect(await s.entries.storePointer({ source: "claude-desktop", file: other, key: "fresh", description_hash: "h", added_by: ME }, true)).toEqual({ outcome: "stored", name: "fresh@claude-desktop" });
  });
});
