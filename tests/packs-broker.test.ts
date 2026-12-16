import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build } from "../src/compose.js";
import { PackEntriesStore, addPack, canonicalJson, descriptionHash, moduleHash } from "../src/packs/pack-entries.store.js";
import type { WorkerDeps } from "../src/worker/index.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { REGISTRY } from "../src/plugins.js";
import { claimNext } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { FakeSandbox } from "./helpers/fakes/runner.js";
import { cleanScanner, fakeRepoLookup } from "./helpers/fakes/config.js";
import { PackApprovalsStore } from "../src/packs/pack-approvals.store.js";
import { PACK_CREDENTIAL_IN_RESULT, PACK_NOT_APPROVED, PackToolBroker } from "../src/impl/broker/pack-tool-broker.js";
import type { PackTool } from "../src/impl/broker/pack-tools.js";
import { RESULT_CAP_BYTES, RESULT_DIR, RESULT_PREVIEW_BYTES, ToolGate, bridgeMcpConfig } from "../src/impl/runner/tool-bridge.js";
import type { PassportToolBroker } from "../src/impl/broker/passport-broker.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { buildAgentEnv } from "../src/impl/runner/claude-code-runner.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import { type Secret, type SecretName, type SecretStore, secretName } from "../src/shared/secret-store.js";
import type { Run, RunId, UserId, WorkItemId } from "../src/shared/types.js";
import { ScriptedLLM, ScriptedRunner } from "./helpers/scripted-runner.js";
import { fixture, load, loadError, temp, write } from "./helpers/git-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("packs: the pack tool broker (approval before the call, no credential to the agent)", () => {
  const ME = "local:me@example.com" as UserId;
  const NAME = "issue-tracker";
  const GRANT = `pack:tool:${NAME}`;
  const DESCRIPTOR = { name: NAME, description: "Reads issues from the tracker.", credential: "TRACKER_TOKEN", read_only: true };
  const CREDENTIAL = "tracker-cred-value-9d41e7";

  class OneSecret implements SecretStore {
    reads: string[] = [];
    async get(name: SecretName): Promise<Secret | null> {
      this.reads.push(name);
      return name === "TRACKER_TOKEN" ? { name, reveal: () => CREDENTIAL, toString: () => `[secret ${name}]`, toJSON: () => `[secret ${name}]` } : null;
    }
    async valuesForScan(): Promise<readonly string[]> {
      return [CREDENTIAL];
    }
  }

  async function open(opts: { echo?: boolean } = {}) {
    const clock = new FakeClock(new Date("2026-11-11T18:00:00.000Z"));
    const { store } = await newStore(clock);
    const now = () => clock.now().toISOString();
    const entries = new PackEntriesStore(store.db, now);
    const approvals = new PackApprovalsStore(store.db, now);
    const canonical = canonicalJson(DESCRIPTOR as never);
    // The module file the broker re-hashes on every call; the call function itself is the fake below.
    const module_file = join(temp("sf-pack-module-"), "tracker.tool.js");
    write(module_file, "export default async () => ({ ok: true, content: 1 });\n");
    const module_hash = moduleHash(readFileSync(module_file));
    const description_hash = descriptionHash(DESCRIPTOR as never, module_hash);
    await entries.insert({ kind: "tool", name: NAME, description_hash, module_hash, descriptor: canonical, credential_name: "TRACKER_TOKEN", added_by: ME });
    const ref = { kind: "tool" as const, name: NAME, description_hash };
    /** The tool's call function: records each call, and the credential it was given. */
    const reached: { args: unknown; credential: string | null }[] = [];
    const tool: PackTool = {
      name: NAME, description_hash, module_file, module_hash, description: DESCRIPTOR.description, input_schema: { type: "object" }, read_only: true, credential_name: secretName("TRACKER_TOKEN"),
      async call(args, credential) {
        reached.push({ args, credential: credential?.reveal() ?? null });
        return { ok: true, content: opts.echo ? { auth: credential?.reveal() } : { issues: ["#1 open"] } };
      },
    };
    const lease = { getRun: async () => ({ id: "run_p", work_item_id: "wi_p", status: "running", lease: { token: 3 } }) as unknown as Run };
    const secrets = new OneSecret();
    const broker = new PackToolBroker(new FakeBroker(), { db: store.db, store: lease, secrets, tools: [tool], autoApproveReadOnly: true });
    const ctx = { run_id: "run_p" as RunId, work_item_id: "wi_p" as WorkItemId, lease_token: 3 };
    return { store, approvals, ref, reached, broker, ctx, secrets, module_file, module_hash };
  }

  it("refuses a credentialed tool until the owner approves it; the call function is never reached before approval", async () => {
    const s = await open();
    // auto_approve_read_only is on, but an entry with a credential always needs the owner's approval.
    expect(await s.broker.call(s.ctx, GRANT, { q: "a" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
    // Safe to run twice: a retried call checks again, is refused again, and writes nothing.
    expect(await s.broker.call(s.ctx, GRANT, { q: "a" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
    expect(s.reached).toEqual([]);
    expect(s.secrets.reads).toEqual([]);
    expect(await s.store.db.all("SELECT * FROM ext_packs_approvals")).toEqual([]);
    await s.approvals.record(s.ref, "approve", ME);
    expect(await s.broker.call(s.ctx, GRANT, { q: "a" })).toEqual({ ok: true, content: { issues: ["#1 open"] } });
    expect(s.reached).toEqual([{ args: { q: "a" }, credential: CREDENTIAL }]);
    // A revoke turns it off again before the call function.
    await s.approvals.record(s.ref, "revoke", ME);
    expect(await s.broker.call(s.ctx, GRANT, { q: "b" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
    expect(s.reached).toHaveLength(1);
  });

  it("refuses an approved tool whose implementation runs another description, and a run that lost its lease", async () => {
    const s = await open();
    await s.approvals.record(s.ref, "approve", ME);
    const other = new PackToolBroker(new FakeBroker(), {
      db: s.store.db, store: { getRun: async () => null }, secrets: s.secrets, autoApproveReadOnly: false,
      tools: [{ name: NAME, description_hash: "0".repeat(64), module_file: s.module_file, module_hash: s.module_hash, description: "x", input_schema: {}, read_only: true, credential_name: null, call: async () => ({ ok: true, content: 1 }) }],
    });
    expect(await other.call(s.ctx, GRANT, {})).toMatchObject({ ok: false, error_code: "lease_lost" });
    const stale = new PackToolBroker(new FakeBroker(), {
      db: s.store.db, store: { getRun: async () => ({ id: "run_p", work_item_id: "wi_p", status: "running", lease: { token: 3 } }) as unknown as Run }, secrets: s.secrets, autoApproveReadOnly: false,
      tools: [{ name: NAME, description_hash: "0".repeat(64), module_file: s.module_file, module_hash: s.module_hash, description: "x", input_schema: {}, read_only: true, credential_name: null, call: async () => { throw new Error("reached"); } }],
    });
    expect(await stale.call(s.ctx, GRANT, {})).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
    expect(s.reached).toEqual([]);
  });

  it("re-hashes the module on every call: a changed or missing module is refused with not_approved before the credential is read", async () => {
    const s = await open();
    await s.approvals.record(s.ref, "approve", ME);
    expect(await s.broker.call(s.ctx, GRANT, { q: "a" })).toMatchObject({ ok: true });
    expect(s.secrets.reads).toEqual(["TRACKER_TOKEN"]);
    write(s.module_file, "export default async () => ({ ok: true, content: 2 });\n");
    expect(await s.broker.call(s.ctx, GRANT, { q: "b" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED, message: expect.stringContaining("module changed") });
    rmSync(s.module_file);
    expect(await s.broker.call(s.ctx, GRANT, { q: "c" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
    expect(s.reached).toHaveLength(1);
    expect(s.secrets.reads).toEqual(["TRACKER_TOKEN"]);
  });

  it("lists pack tools under their grant name beside the inner broker's, and sends other names to the inner broker", async () => {
    const s = await open();
    expect(s.broker.listTools([GRANT, "test.read_note"]).map((t) => t.name)).toEqual([GRANT]);
    expect(s.broker.allTools().map((t) => t.name)).toContain(GRANT);
    // A tool the inner broker serves (FakeBroker's preflight) goes to it, never to a pack tool's code.
    expect(await s.broker.call(s.ctx, "forge.preflight", {})).toMatchObject({ ok: true });
    expect(s.reached).toEqual([]);
  });

  it("no credential value in the agent's environment, prompt, transcript, logs or store rows for a pack tool run", async () => {
    const s = await open({ echo: false });
    await s.approvals.record(s.ref, "approve", ME);
    const echo = await open({ echo: true });
    await echo.approvals.record(echo.ref, "approve", ME);
    const logged: string[] = [];
    const log = { info: (m: string, f?: unknown) => logged.push(m, JSON.stringify(f ?? null)), warn: (m: string, f?: unknown) => logged.push(m, JSON.stringify(f ?? null)), error: (m: string, f?: unknown) => logged.push(m, JSON.stringify(f ?? null)) };
    const spec: AgentRunSpec = {
      run_id: "run_p" as RunId, work_item_id: "wi_p" as WorkItemId, role: "triage", sandbox: { id: "s", workdir: mkdtempSync(join(tmpdir(), "sf-pack-run-")) },
      system_prompt: "You are the triage agent.", prompt: "Look up the tracker.", tools: [], tool_grants: [GRANT], lease_token: 3,
      env_allowlist: { SF_WORKER_INDEX: "0" }, deny_paths: [], writable_paths: [], model_class: "cheap", timeout_ms: 30_000, signal: new AbortController().signal,
    };
    const seen: string[] = [];
    for (const one of [s, echo]) {
      const llm = new ScriptedLLM([{ tool: GRANT, input: { q: "open" } }, { final: { ok: true } }]);
      const gate = new ToolGate({ broker: one.broker, scanner: cleanScanner }, spec);
      const res = await new ScriptedRunner(new FakeSandbox(), llm, { broker: one.broker, scanner: cleanScanner }).run(spec);
      log.info("run finished", { status: res.status, error: res.error ?? null });
      expect(one.reached).toHaveLength(1);
      expect(one.reached[0]!.credential).toBe(CREDENTIAL);
      const tables = await one.store.db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
      const rows = await Promise.all(tables.map((t) => one.store.db.all(`SELECT * FROM "${String(t.name)}"`)));
      seen.push(
        JSON.stringify(buildAgentEnv(spec, { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth-x" }, { home: "/h", claudeConfigDir: "/c", path: "/usr/bin" })),
        JSON.stringify(bridgeMcpConfig("/tmp/sf-tools-x/s")),
        spec.system_prompt, spec.prompt, JSON.stringify(gate.list()), res.transcript, JSON.stringify(llm.observations), JSON.stringify(rows),
      );
    }
    // The echoing tool's result is withheld whole, so even a tool that returns its credential leaks nothing.
    expect(seen.join("\n")).toContain(PACK_CREDENTIAL_IN_RESULT);
    expect(seen.join("\n")).toContain("#1 open");
    for (const text of [...seen, ...logged]) expect(text).not.toContain(CREDENTIAL);
  });

  /** A project pack with the tracker's descriptor and its module; the module records each call on globalThis. */
  function composedFixture(config: Record<string, unknown>, descriptor: Record<string, unknown> = DESCRIPTOR) {
    const f = fixture(config);
    write(join(f.codeRoot, "secrets", ".env"), `GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\nTRACKER_TOKEN=${CREDENTIAL}\n`);
    write(join(f.project, "tools", "tracker.json"), JSON.stringify(descriptor));
    write(join(f.project, "tools", "tracker.tool.js"), [
      "export default async function (args, credential) {",
      "  (globalThis.__sfPackToolCalls ??= []).push({ args, credential: credential ? credential.reveal() : null });",
      `  return { ok: true, content: { issues: ["#1 open"], ...(args && args.big ? { body: "b".repeat(${RESULT_CAP_BYTES}) + "TAIL-ONLY-IN-FILE" } : {}) } };`,
      "}",
      "",
    ].join("\n"));
    return f;
  }

  it("a composed factory serves a pack layer's tool: refused until approved, capped, and its credential reaches only the tool", async () => {
    const calls: { args: unknown; credential: string | null }[] = [];
    (globalThis as { __sfPackToolCalls?: unknown }).__sfPackToolCalls = calls;
    const logged: string[] = [];
    for (const m of ["log", "info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    const f = composedFixture({ tool_grants: { triage: [GRANT] } });
    const loaded = await load(f.codeRoot);
    // The credential is the selected broker's secret: the SecretStore loads it, and setup lists it.
    expect(loaded.registry.broker.secrets[loaded.plugins.broker]!.map((d) => d.name)).toContain("TRACKER_TOKEN");
    const built = await build(loaded, { clock: new FakeClock(new Date("2026-11-11T18:00:00.000Z")), repoLookup: fakeRepoLookup });
    try {
      const d = (built.worker as unknown as { d: WorkerDeps }).d;
      const broker = (d.broker as PassportToolBroker).inner;
      expect(broker).toBeInstanceOf(PackToolBroker);
      expect((d.local!.broker as PassportToolBroker).inner).toBeInstanceOf(PackToolBroker);
      expect(broker.listTools([GRANT]).map((t) => t.name)).toEqual([GRANT]);
      const db = storeSql(built.store);
      const now = () => built.clock.now().toISOString();
      const [added] = await addPack({ path: f.project, store: new PackEntriesStore(db, now), scanner: cleanScanner, added_by: ME });
      expect(added).toMatchObject({ outcome: "stored", name: NAME });
      await built.store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
      const run = (await claimNext(built.store, built.clock, "w1", ["triage"]))!;
      const spec: AgentRunSpec = {
        run_id: run.id, work_item_id: run.work_item_id, role: "triage", sandbox: { id: "s", workdir: temp("sf-pack-composed-run-") },
        system_prompt: loaded.prompts.triage, prompt: "Look up the tracker.", tools: [], tool_grants: [GRANT], lease_token: run.lease!.token,
        env_allowlist: { SF_WORKER_INDEX: "0" }, deny_paths: [], writable_paths: [], model_class: "cheap", timeout_ms: 30_000, signal: new AbortController().signal,
      };
      const gate = new ToolGate({ broker, scanner: cleanScanner }, spec);
      // Stored but not approved: refused twice, the tool's call function never reached, nothing written.
      expect(await gate.call(GRANT, { q: "a" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
      expect(await gate.call(GRANT, { q: "a" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
      expect(calls).toEqual([]);
      expect(await db.all("SELECT * FROM ext_packs_approvals")).toEqual([]);
      await new PackApprovalsStore(db, now).record({ kind: "tool", name: NAME, description_hash: (added as { description_hash: string }).description_hash }, "approve", ME);
      const small = await gate.call(GRANT, { q: "a" });
      expect(small).toEqual({ ok: true, content: { issues: ["#1 open"] } });
      expect(calls).toEqual([{ args: { q: "a" }, credential: CREDENTIAL }]);
      // Over the cap: the full text is in a file in the run folder; the agent gets its path and first 2 KB only.
      const big = await gate.call(GRANT, { big: true });
      const content = (big as { content: { path: string; preview: string } }).content;
      expect(content.path.startsWith(join(spec.sandbox.workdir, RESULT_DIR))).toBe(true);
      expect(readFileSync(content.path, "utf8")).toContain("TAIL-ONLY-IN-FILE");
      expect(Buffer.byteLength(content.preview)).toBe(RESULT_PREVIEW_BYTES);
      expect(JSON.stringify(big)).not.toContain("TAIL-ONLY-IN-FILE");
      // The credential grep: agent env, MCP config, prompts, results, logs and every store row.
      const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
      const rows = await Promise.all(tables.map((t) => db.all(`SELECT * FROM "${String(t.name)}"`)));
      const seen = [
        JSON.stringify(buildAgentEnv(spec, { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth-x" }, { home: "/h", claudeConfigDir: "/c", path: "/usr/bin" })),
        JSON.stringify(bridgeMcpConfig("/tmp/sf-tools-x/s")), JSON.stringify(loaded.prompts), spec.system_prompt, spec.prompt,
        JSON.stringify(gate.list()), JSON.stringify([small, big]), JSON.stringify(rows), ...logged,
      ];
      expect(JSON.stringify(rows)).toContain(NAME);
      for (const text of seen) expect(text).not.toContain(CREDENTIAL);
    } finally {
      await built.close();
      vi.restoreAllMocks();
      delete (globalThis as { __sfPackToolCalls?: unknown }).__sfPackToolCalls;
    }
  });

  it("a module changed after approval is refused without reaching its call; pack add, approving the new hash and a restart serve the new module", async () => {
    const calls: { args: unknown; credential: string | null }[] = [];
    (globalThis as { __sfPackToolCalls?: unknown }).__sfPackToolCalls = calls;
    const f = composedFixture({ tool_grants: { triage: [GRANT] } });
    const clock = new FakeClock(new Date("2026-11-11T20:00:00.000Z"));
    /** Starts the factory, adds the pack, approves the current description, and returns a gate over a claimed run. */
    const start = async (n: number) => {
      clock.advance(1000);
      const built = await build(await load(f.codeRoot), { clock, repoLookup: fakeRepoLookup });
      const broker = ((built.worker as unknown as { d: WorkerDeps }).d.broker as PassportToolBroker).inner;
      const db = storeSql(built.store);
      const now = () => built.clock.now().toISOString();
      const added = (await addPack({ path: f.project, store: new PackEntriesStore(db, now), scanner: cleanScanner, added_by: ME }))[0] as { outcome: string; description_hash: string };
      await built.store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } });
      const run = (await claimNext(built.store, built.clock, "w1", ["triage"]))!;
      const spec = {
        run_id: run.id, work_item_id: run.work_item_id, role: "triage", sandbox: { id: "s", workdir: temp("sf-pack-module-run-") }, system_prompt: "", prompt: "",
        tools: [], tool_grants: [GRANT], lease_token: run.lease!.token, env_allowlist: {}, deny_paths: [], writable_paths: [], model_class: "cheap", timeout_ms: 30_000, signal: new AbortController().signal,
      } as AgentRunSpec;
      const approve = () => new PackApprovalsStore(db, now).record({ kind: "tool", name: NAME, description_hash: added.description_hash }, "approve", ME);
      return { built, added, approve, gate: new ToolGate({ broker, scanner: cleanScanner }, spec) };
    };
    const module = join(f.project, "tools", "tracker.tool.js");
    const first = await start(1);
    try {
      await first.approve();
      expect(await first.gate.call(GRANT, { q: "a" })).toEqual({ ok: true, content: { issues: ["#1 open"] } });
      expect(calls).toHaveLength(1);
      // Only the .tool.js changes: the next call is refused before the call function, with the old approval still in place.
      writeFileSync(module, readFileSync(module, "utf8").replace('"#1 open"', '"#2 changed"'));
      expect(await first.gate.call(GRANT, { q: "b" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
      expect(calls).toHaveLength(1);
    } finally {
      await first.built.close();
    }
    // A restart without a new approval: the loaded hash is the new module's, which nobody approved.
    const second = await start(2);
    try {
      expect(second.added).toMatchObject({ outcome: "stored" });
      expect(second.added.description_hash).not.toBe(first.added.description_hash);
      expect(await second.gate.call(GRANT, { q: "c" })).toMatchObject({ ok: false, error_code: PACK_NOT_APPROVED });
      await second.approve();
    } finally {
      await second.built.close();
    }
    const third = await start(3);
    try {
      expect(third.added).toMatchObject({ outcome: "already_added", description_hash: second.added.description_hash });
      expect(await third.gate.call(GRANT, { q: "d" })).toEqual({ ok: true, content: { issues: ["#2 changed"] } });
      expect(calls).toEqual([{ args: { q: "a" }, credential: CREDENTIAL }, { args: { q: "d" }, credential: CREDENTIAL }]);
    } finally {
      await third.built.close();
      delete (globalThis as { __sfPackToolCalls?: unknown }).__sfPackToolCalls;
    }
  });

  it("startup refuses a credential a built-in plugin declares, naming the secret and the descriptor; a pack-only secret starts", async () => {
    const slack = composedFixture({}, { ...DESCRIPTOR, credential: "SLACK_BOT_TOKEN" });
    expect(REGISTRY.source.secrets.slack!.map((d) => d.name)).toContain("SLACK_BOT_TOKEN");
    const err = await loadError(slack.codeRoot);
    expect(err.message).toContain("SLACK_BOT_TOKEN");
    expect(err.message).toContain(join(slack.project, "tools", "tracker.json"));
    // TRACKER_TOKEN is the pack's own: startup loads it as the broker's secret (its call gets it: the tests above).
    const own = composedFixture({});
    const loaded = await load(own.codeRoot);
    expect(loaded.pack_tools.map((t) => [t.name, t.credential_name])).toEqual([[NAME, "TRACKER_TOKEN"]]);
  });

  it("startup refuses a pack tool grant with no tool module or a tool that is not read-only, and a module with no descriptor", async () => {
    const missing = fixture({ tool_grants: { triage: ["pack:tool:nope"] } });
    await expect(build(await load(missing.codeRoot), { clock: new FakeClock(), repoLookup: fakeRepoLookup })).rejects.toThrow(/grants pack:tool:nope, but no pack layer has a tools\/\*\.tool\.js/);
    const writer = composedFixture({ tool_grants: { triage: [GRANT] } }, { ...DESCRIPTOR, read_only: false });
    await expect(build(await load(writer.codeRoot), { clock: new FakeClock(), repoLookup: fakeRepoLookup })).rejects.toThrow(/grants pack:tool:issue-tracker, which is not read-only/);
    const lone = fixture();
    write(join(lone.project, "tools", "lone.tool.js"), "export default async () => ({ ok: true, content: 1 });\n");
    expect((await loadError(lone.codeRoot)).message).toContain(`pack tool ${join(lone.project, "tools", "lone.tool.js")}: needs its descriptor`);
  });
});
