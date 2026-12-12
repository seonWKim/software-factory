import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionParts } from "../src/compose.js";
import { Sessions, type SessionFile, type SessionPassports } from "../src/core/session.js";
import { PassportToolBroker } from "../src/impl/broker/passport-broker.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { WorkItem } from "../src/shared/types.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { type SessionWho, sessionDeps } from "../src/session-cmd.js";
import { RunPassports } from "../src/worker/passports/run-passports.js";
import { FakeAuth, FakeIssues, FakeSandbox, MemorySessionFiles, passportIdentity } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { alice, cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// `factory session` carries a run passport (design 05-interactive-sessions): start mints one for the session run, and
// finish and abandon, each in its own CLI process, mint it again from the run's lease token and revoke it. Every broker
// call goes through PassportToolBroker; a call with no valid passport is refused and audited. Identity is real (an
// in-memory SQLite database and a fixed key); the store is SQLite; sandbox, broker and issues are fakes.

const WHO: SessionWho = { cliUser: "github:1" as SessionWho["cliUser"], env: { gitEmail: null, osUser: null }, githubSource: false };

async function running(store: FactoryStore, n = 1): Promise<WorkItem> {
  const { item } = await store.createWorkItem({ ...issue(n), title: `Item ${n}` }, system);
  const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: ["src/a/"], tier: 2, done_criteria: ["x"] } });
  if (!r.ok) throw new Error(r.reason);
  return r.item;
}

/** A session's parts as buildSessionParts gives them, and a fresh sessionDeps per call: one CLI process each. */
async function harness() {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const { identity, audit, db } = await passportIdentity();
  const broker = new FakeBroker();
  const sandbox = new FakeSandbox();
  sandbox.changedFiles = ["src/a/x.ts"];
  const parts = {
    clock, store, scanner: cleanScanner, sandbox, broker, auth: new FakeAuth(), github: {} as SessionParts["github"], config,
    local: { broker, sandbox }, learned: { get: () => undefined } as unknown as SessionParts["learned"], identity, close: async () => {},
    live: { values: () => ({ lease_ms: config.lease_ms }) } as unknown as SessionParts["live"], install_cache: "/run-deps",
  } as SessionParts;
  const stateDir = tempDir("session-passport-");
  const process = () => sessionDeps(parts, stateDir, new AbortController().signal, WHO, new NoKeepAwake()).sessions;
  const passports = async () => (await db.all("SELECT id, kind, restrictions FROM identity_passports WHERE kind = 'run' ORDER BY rowid")).map((r) => ({ id: String(r.id), r: JSON.parse(String(r.restrictions)) as Record<string, string[]> }));
  const revoked = async () => (await db.all("SELECT passport_id, revoked_by, reason FROM identity_revocations ORDER BY rowid"));
  return { store, broker, stateDir, process, passports, revoked, audit };
}

describe("session run passports", () => {
  it("start mints a passport for the session run: its item, its branch and the session's forge tools", async () => {
    const h = await harness();
    const it0 = await running(h.store);
    const r = await h.process().start({ target: it0.id, person: alice });
    expect(r.ok).toBe(true);
    const [minted] = await h.passports();
    expect(minted!.r).toMatchObject({
      actions: ["use_tool"], items: [it0.id], runs: [r.file!.run_id], branches: [`factory/${it0.id}`], audience: ["tool-broker"],
      tools: expect.arrayContaining(["git.store_branch", "forge.preflight"]),
    });
  });

  it("finish in a later process mints the passport again from the lease token, stores the branch under it and revokes it; nothing of it is on disk", async () => {
    const h = await harness();
    const it0 = await running(h.store);
    const started = await h.process().start({ target: it0.id, person: alice });
    const file = started.file!;
    const onDisk = await readFile(join(h.stateDir, "sessions", `${it0.id}.json`), "utf8");
    expect(Object.keys(JSON.parse(onDisk) as SessionFile).sort()).toEqual(["branch", "folder", "run_id", "token", "work_item_id"]);
    expect(onDisk).not.toMatch(/passport|pp_/);

    const finished = await h.process().finish({});
    expect(finished.ok).toBe(true);
    expect(h.broker.stores.map((c) => c.name)).toEqual([STORE_BRANCH]);
    const all = await h.passports();
    const again = all.find((p) => p.id !== all[0]!.id && p.r.runs?.[0] === file.run_id);
    expect(again?.r).toMatchObject({ items: [it0.id], runs: [file.run_id], branches: [`factory/${it0.id}`] });
    expect(await h.revoked()).toEqual([{ passport_id: again!.id, revoked_by: expect.stringMatching(/^session:/), reason: "session finish called the broker" }]);
    expect(await h.audit()).toContainEqual(expect.objectContaining({ passport_id: again!.id, principal: "service:worker", action: "use_tool", decision: "allow", reason: "allowed" }));
    // No passport token was written anywhere under the state folder.
    for (const name of await readdir(h.stateDir, { recursive: true })) {
      const text = await readFile(join(h.stateDir, String(name)), "utf8").catch(() => "");
      expect(text).not.toMatch(/passport/);
    }
  });

  it("abandon in a later process mints the passport again from the lease token and revokes it", async () => {
    const h = await harness();
    const it0 = await running(h.store);
    const file = (await h.process().start({ target: it0.id, person: alice })).file!;
    expect((await h.process().abandon({})).ok).toBe(true);
    const again = (await h.passports()).filter((p) => p.r.runs?.[0] === file.run_id).at(-1)!;
    expect(again.r).toMatchObject({ items: [it0.id], runs: [file.run_id] });
    expect(await h.revoked()).toEqual([expect.objectContaining({ passport_id: again.id, reason: "session abandoned" })]);
  });
});

describe("a session tool call without a valid passport", () => {
  /** Sessions over the guarded broker, with `passports` in place of the process's own (`mint: false`: none is minted). */
  async function guarded(mint: "none" | "revoked") {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const { identity, audit } = await passportIdentity();
    const runs = new RunPassports(identity);
    const inner = new FakeBroker();
    const broker = new PassportToolBroker(inner, { checker: identity, passportOf: (run) => runs.passportOf(run) });
    const passports: SessionPassports = {
      begin: async (req) => {
        if (mint === "none") return;
        const issued = await runs.begin(req);
        await identity.revoke(issued.passport.id, "test", "revoked before the call");
      },
      end: () => undefined,
      revoke: async () => undefined,
    };
    const sandbox = new FakeSandbox();
    sandbox.changedFiles = ["src/a/x.ts"];
    const sessions = new Sessions({
      store, sandbox, broker, scanner: cleanScanner, auth: new FakeAuth(), clock, config, log: silent, files: new MemorySessionFiles(),
      issues: new FakeIssues({}), toolEnv: {}, owner: "session:host:1", passports,
    });
    const it0 = await running(store);
    const file = (await sessions.start({ target: it0.id, person: alice })).file!;
    return { sessions, inner, audit, store, file };
  }

  it("is refused and audited when the process holds no passport for the run", async () => {
    const t = await guarded("none");
    const r = await t.sessions.finish({});
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("push: passport_missing");
    expect(t.inner.stores).toEqual([]);
    const rows = await t.audit();
    expect(rows).toContainEqual(expect.objectContaining({ passport_id: "none", principal: "unknown", action: "use_tool", decision: "deny", reason: "passport_missing" }));
    const row = rows.find((x) => x.reason === "passport_missing")!;
    expect(JSON.parse(String(row.resource))).toMatchObject({ run: t.file.run_id, item: t.file.work_item_id, tool: STORE_BRANCH, branch: t.file.branch });
    expect((await t.store.getRun(t.file.run_id))?.status).toBe("running");
  });

  it("is refused and audited when the passport is revoked", async () => {
    const t = await guarded("revoked");
    const r = await t.sessions.finish({});
    expect(r.lines.join("\n")).toContain("push: passport_denied: git.store_branch: revoked");
    expect(t.inner.stores).toEqual([]);
    expect(await t.audit()).toContainEqual(expect.objectContaining({ principal: "service:worker", action: "use_tool", decision: "deny", reason: "revoked" }));
  });
});
