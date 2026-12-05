import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localProject } from "../src/load-config.js";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { gitHost } from "../src/runtime/host-id.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { BasePullResult, BaseSyncResult, BaseSyncSpec, LocalMergeResult, LocalMergeSpec } from "../src/shared/local-merge-sandbox.js";
import { runLocalCli } from "../src/core/local-cli.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { LocalForge } from "../src/impl/forge/local-forge.js";
import { GitHubForge } from "../src/impl/github/github-forge.js";
import type { GitHubClient } from "../src/impl/github/github-client.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { BasePushInput, Forge } from "../src/shared/forge.js";
import type { Sandbox } from "../src/shared/sandbox.js";
import carry from "../src/outbound/migrations/20261109T1200-outbound-carry-base-pushes.migration.js";
import { actionOf } from "../src/outbound/intents.js";
import type { MigrationDb, SqlDriver } from "../src/state/index.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore, system, w1 } from "./helpers/store.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";

// The base push (design 05-sources, Local items; RFC 0015 M8): a merge delivered with a forge selected stores one
// keyed `push_base` action before it closes the item, to the base's destination; outbound's `local` target fetches
// the remote base, merges it when it moved, and pushes conditionally, retrying with its batch's backoff. With no
// forge nothing is stored and nothing remote is touched.

const ME = "local:me@example.com" as UserId;
const WHO = { provider: "local" as const, subject: "me@example.com" };
const SHA = (c: string) => c.repeat(40);
const T0 = "2026-11-08T10:00:00.000Z";
const project = localProject({ owner: "o", name: "r" });
const cfg: FactoryConfig = { ...config, project, local_only: true, repo: { ...config.repo, path: "/nowhere" } };

/** A sandbox that merges and syncs with no git: each call is recorded, and `sync` decides what the remote looks like. */
class FakeMergeSandbox {
  merges: LocalMergeSpec[] = [];
  syncs: BaseSyncSpec[] = [];
  sync: () => BaseSyncResult = () => ({ synced: true, local: SHA("b"), remote: SHA("0"), contains: false, not_updated: [] });
  async mergeLocal(spec: LocalMergeSpec): Promise<LocalMergeResult> {
    this.merges.push(spec);
    return { merged: true, sha: SHA("a"), already: false, not_updated: [] };
  }
  async localConflicts(): Promise<string[]> {
    return [];
  }
  async syncBase(spec: BaseSyncSpec): Promise<BaseSyncResult> {
    this.syncs.push(spec);
    return this.sync();
  }
}

/** The merge sandbox that can also fast-forward the local base to the remote one, recording each pull. */
class FakePullSandbox extends FakeMergeSandbox {
  pulls: { repo: string; base_ref: string }[] = [];
  async pullBase(spec: { repo: string; base_ref: string }): Promise<BasePullResult> {
    this.pulls.push(spec);
    return { pulled: true, from: SHA("0"), to: SHA("d"), not_updated: [] };
  }
}

/** A forge that only pushes a base: `fail` makes the next pushes throw, as a rate limit or an outage does. */
function fakeForge() {
  const pushes: BasePushInput[] = [];
  const state = { fail: null as string | null };
  const forge = {
    ref_type: "github_issue",
    async pushBase(input: BasePushInput) {
      pushes.push(input);
      if (state.fail) throw new Error(state.fail);
    },
  } as unknown as Forge;
  return { forge, pushes, state };
}

async function setup(opts: { forge?: Forge; store?: FactoryStore; clock?: FakeClock; repo?: string } = {}) {
  const clock = opts.clock ?? new FakeClock();
  const store = opts.store ?? (await newStore(clock)).store;
  const created = await runLocalCli(
    { answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: ME, from: "git user.email" }, project: async () => project.key, read: async () => "b", newId: () => `id${Math.random()}` },
    { action: "create", title: "t", bodyFile: "b" },
  );
  const id = created.lines[0] as WorkItemId;
  const item = (await store.getWorkItem(id))!;
  const moved = await store.transition({
    id, expected_version: item.version, actor: system, reason: "review_passed",
    patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" },
  });
  if (!moved.ok) throw new Error("setup transition failed");
  const sandbox = new FakeMergeSandbox();
  const controller = replica(store, clock, sandbox, opts.forge, undefined, opts.repo);
  return { store, clock, sandbox, controller, id };
}

function replica(
  store: FactoryStore, clock: FakeClock, sandbox: FakeMergeSandbox, forge?: Forge, host?: { replica_id: string; git_host: { id: string; flush_all: boolean } }, repo?: string,
) {
  const auth = new OwnerAuth(store);
  return new ControllerRole({
    store, sources: [new LocalSource(store)], auth, clock, config: repo ? { ...cfg, repo: { ...cfg.repo, path: repo } } : cfg, log: silent, scanner: cleanScanner,
    sandbox: sandbox as unknown as Sandbox, repeated_failure_rule: false, ...(forge ? { forge } : {}), ...host,
  });
}

/** The item's base push action (RFC 0015 M8): delivered or not, and its outcome. */
async function basePush(f: Awaited<ReturnType<typeof setup>>) {
  const db = (f.store as unknown as { db: SqlDriver }).db;
  const rows = await db.all("SELECT * FROM outbound_actions WHERE action = 'push_base' AND work_item_id = ?", [f.id]);
  return rows.map((r) => {
    const a = actionOf(r);
    return { key: (r.intent_key as string | null) ?? null, target: a.target, args: a.args, delivered: a.delivered_at !== null, outcome: a.delivered_ref === null ? null : JSON.parse(a.delivered_ref) };
  });
}

/**
 * `factory merge` through the merge queue (RFC 0015 M8): the change enters, its merge-check run is completed green
 * as a worker would, and the run's result requests the merge of outbound. Applied alone, with no outbox step after
 * it, so nothing is merged yet.
 */
async function merge(f: Awaited<ReturnType<typeof setup>>): Promise<void> {
  expect(await f.controller.mergeLocal(f.id, WHO, "k")).toBeNull();
  const run = await claimNext(f.store, f.clock, w1, ["merge-check"]);
  expect(run?.kind).toBe("merge-check");
  await f.store.completeRun(run!.id, run!.lease!.token, { status: "succeeded", summary: "s", data: { result: "green", base_sha: SHA("0") } });
  const done = (await f.store.listRuns(f.id)).find((r) => r.id === run!.id)!;
  await (await f.controller.unit("run-results")).apply(done);
  expect(f.sandbox.merges).toEqual([]);
  expect(await f.store.getWorkItem(f.id)).toMatchObject({ stage: "REVIEW", blocked_on: "ci", blocked_reason: "merge_queued" });
  // Outbound makes the merge; its DeliveryCompleted closes the item.
  await f.controller.tickOutbox();
  expect(f.sandbox.merges).toHaveLength(1);
}

describe("base push: queued by the merge's delivery, made by outbound's local target", () => {
  it("solo, no forge: the merge moves the local base and queues no push; nothing remote is called", async () => {
    const f = await setup();
    await merge(f);
    await f.controller.tickOutbox();
    expect(f.sandbox.merges).toHaveLength(1);
    expect(await f.store.getWorkItem(f.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed", merge_sha: SHA("a") });
    expect(await basePush(f)).toEqual([]);
    expect(f.sandbox.syncs).toEqual([]);
    const reply = (await f.store.listItemMessages(f.id)).find((m) => m.marker.startsWith("<!-- factory:local-merged:"))!;
    expect(reply.body).toContain("no push");
  });

  it("with a forge: one keyed push to the base's destination; the item closes before it, so a failing push leaves it closed", async () => {
    const g = fakeForge();
    g.state.fail = "network unreachable";
    const f = await setup({ forge: g.forge });
    await merge(f);
    // Merged and closed, the push only stored: no fetch, no push yet.
    const closed = (await f.store.getWorkItem(f.id))!;
    expect(closed).toMatchObject({ stage: "CLOSED", close_reason: "completed", merge_sha: SHA("a") });
    expect(f.sandbox.syncs).toEqual([]);
    expect(g.pushes).toEqual([]);
    expect(await basePush(f)).toMatchObject([
      { key: `push_base:${f.id}:${SHA("a")}`, target: { type: "git", id: "local:main:push" }, args: { base_ref: "main", merge_sha: SHA("a") }, delivered: false },
    ]);

    await f.controller.tickOutbox();
    expect(g.pushes).toEqual([{ repo: "/nowhere", base_ref: "main", sha: SHA("b"), expected_sha: SHA("0") }]);
    expect(await basePush(f)).toMatchObject([{ delivered: false }]);
    // The item did not change at all.
    expect(await f.store.getWorkItem(f.id)).toEqual(closed);
  });

  it("a base push pending in the old table at upgrade becomes one keyed push_base action, and a solo controller built as compose builds it pushes it once", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    const db = (f.store as unknown as { db: SqlDriver }).db;
    const insert = "INSERT INTO outbound_base_pushes (work_item_id, base_ref, merge_sha, next_attempt_at, finished_at, created_at) VALUES (?, ?, ?, ?, ?, ?)";
    await db.run(insert, [f.id, "main", SHA("a"), T0, null, T0]);
    const mdb: MigrationDb = { dialect: db.dialect.name, all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) };
    await carry.up(mdb);
    await carry.up(mdb);
    expect(await basePush(f)).toMatchObject([
      { key: `push_base:${f.id}:${SHA("a")}`, target: { type: "git", id: "local:main:push" }, args: { base_ref: "main", merge_sha: SHA("a") }, delivered: false },
    ]);
    // As one `factory dev` process runs solo: a replica id and the state dir's host id, on the SQLite store.
    const stateDir = mkdtempSync(join(tmpdir(), "sf-state-"));
    const solo = replica(f.store, f.clock, f.sandbox, g.forge, { replica_id: `${hostname()}:4242`, git_host: gitHost(stateDir, "sqlite") });
    await solo.tickOutbox();
    expect(g.pushes).toHaveLength(1);
    expect(await basePush(f)).toMatchObject([{ delivered: true }]);
  });

  it("a replica on a shared store flushes the carried base pushes too (the `local` host's), beside its own host's", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    const db = (f.store as unknown as { db: SqlDriver }).db;
    await db.run("INSERT INTO outbound_base_pushes (work_item_id, base_ref, merge_sha, next_attempt_at, finished_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", [f.id, "main", SHA("a"), T0, null, T0]);
    await carry.up({ dialect: db.dialect.name, all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
    const shared = replica(f.store, f.clock, f.sandbox, g.forge, { replica_id: "h1:1", git_host: { id: "h1", flush_all: false } });
    await shared.tickOutbox();
    expect(g.pushes).toHaveLength(1);
  });

  it("a failing base push holds no later merge on that base: the next item lands while the push retries", async () => {
    const g = fakeForge();
    g.state.fail = "git push failed: protected branch";
    const f = await setup({ forge: g.forge });
    await merge(f);
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(1);
    expect(await basePush(f)).toMatchObject([{ delivered: false }]);

    const next = await setup({ forge: g.forge, store: f.store, clock: f.clock });
    await merge(next);
    expect(await f.store.getWorkItem(next.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
  });

  it("a rate limit or outage keeps the push pending and retries it with backoff", async () => {
    const g = fakeForge();
    g.state.fail = "API rate limit exceeded";
    const f = await setup({ forge: g.forge });
    await merge(f);
    const closed = (await f.store.getWorkItem(f.id))!;
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(1);

    // Before the backoff ends nothing is tried.
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(1);
    f.clock.advance(cfg.retry_base_ms);
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(2);

    g.state.fail = null;
    f.clock.advance(cfg.retry_max_ms);
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(3);
    expect(await basePush(f)).toMatchObject([{ delivered: true, outcome: { pushed: SHA("b") } }]);
    expect(await f.store.getWorkItem(f.id)).toEqual(closed);
    // Delivered: never pushed again.
    f.clock.advance(cfg.retry_max_ms);
    await f.controller.tickOutbox();
    expect(g.pushes).toHaveLength(3);
  });

  it("a remote that already contains the merge is delivered with no push", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    f.sandbox.sync = () => ({ synced: true, local: SHA("a"), remote: SHA("c"), contains: true, not_updated: [] });
    await merge(f);
    await f.controller.tickOutbox();
    expect(g.pushes).toEqual([]);
    expect(await basePush(f)).toMatchObject([{ delivered: true, outcome: { pushed: SHA("c") } }]);
  });

  it("a remote base conflict is delivered as a conflict with origin's sha; the item stays closed and gets no message (its reconcile item takes it)", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    f.sandbox.sync = () => ({ synced: false, conflicts: ["a.txt", "src/c.txt"], remote: SHA("c") });
    await merge(f);
    const closed = (await f.store.getWorkItem(f.id))!;
    await f.controller.tickOutbox();
    f.clock.advance(cfg.retry_max_ms);
    await f.controller.tickOutbox();

    expect(g.pushes).toEqual([]);
    expect(f.sandbox.syncs).toHaveLength(1);
    expect(await basePush(f)).toMatchObject([{ delivered: true, outcome: { conflicts: ["a.txt", "src/c.txt"], remote: SHA("c") } }]);
    expect(await f.store.getWorkItem(f.id)).toEqual(closed);
    const messages = await f.store.listItemMessages(f.id);
    expect(messages.filter((m) => m.marker.startsWith("<!-- factory:base-push-conflict:"))).toEqual([]);
    expect(messages.some((m) => m.body.includes("a.txt"))).toBe(false);
    // The conflict is read from the push itself, as Needs you reads it.
    expect((await f.store.listBasePushBacklogs()).find((b) => b.base_ref === "main")).toEqual({ base_ref: "main", waiting: 1, conflicts: ["a.txt", "src/c.txt"] });
  });

  it("two replicas flushing at once push the base once", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    await merge(f);
    const other = replica(f.store, f.clock, f.sandbox, g.forge);
    await Promise.all([f.controller.tickOutbox(), other.tickOutbox()]);
    expect(g.pushes).toHaveLength(1);
    expect(await basePush(f)).toMatchObject([{ delivered: true }]);
  });
});

// The base pull (design 05-github-sync, base pull): a PR merged on the forge moves origin's base, and the local base
// follows it, so a local merge checked afterwards is checked on, and lands on, the base origin has.
describe("base pull: a merge made on the forge fast-forwards the local base", () => {
  async function pullRows(store: FactoryStore) {
    const db = (store as unknown as { db: SqlDriver }).db;
    return (await db.all("SELECT * FROM outbound_actions WHERE action = 'pull_base'")).map((r) => {
      const a = actionOf(r);
      return { key: (r.intent_key as string | null) ?? null, target: a.target, args: a.args, delivered: a.delivered_at !== null, outcome: a.delivered_ref === null ? null : JSON.parse(a.delivered_ref) };
    });
  }

  it("a merged PR queues one keyed pull of the base, which outbound's local target makes; the same merge again queues nothing more", async () => {
    const g = fakeForge();
    const f = await setup({ forge: g.forge });
    const sandbox = new FakePullSandbox();
    const controller = replica(f.store, f.clock, sandbox, g.forge);
    const merged = { kind: "change_merged" as const, change_ref: "845", head_branch: "factory/wi_x", merge_sha: SHA("d"), merger: null };
    await controller.handleEvent(merged);
    await controller.handleEvent(merged);
    await controller.tickOutbox();
    expect(await pullRows(f.store)).toMatchObject([
      { key: `pull_base:main:${SHA("d")}`, target: { type: "git", id: "local:main:push" }, args: { base_ref: "main", merge_sha: SHA("d") }, delivered: true, outcome: { pulled: SHA("d") } },
    ]);
    expect(sandbox.pulls).toEqual([{ repo: "/nowhere", base_ref: "main" }]);
    // Never a push: the remote already has the merge.
    expect(g.pushes).toEqual([]);
  });

  it("with no remote to read (no forge that pushes the base) a merged PR queues no pull", async () => {
    const f = await setup({ forge: new LocalForge("factory/") });
    const sandbox = new FakePullSandbox();
    const controller = replica(f.store, f.clock, sandbox, new LocalForge("factory/"));
    await controller.handleEvent({ kind: "change_merged", change_ref: "b", head_branch: "b", merge_sha: SHA("d"), merger: null });
    expect(await pullRows(f.store)).toEqual([]);
  });
});

// The git side against a bare repo standing in for the remote: the sandbox's fetch and merge, the forge's push.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(join(dir, file), `${text}\n`);
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", text);
};

function remoteSetup() {
  const root = mkdtempSync(join(tmpdir(), "sf-base-push-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const dev = join(root, "dev");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "init", "--quiet", "-b", "main", repo);
  commit(repo, "README.md", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "--quiet", "origin", "main");
  git(repo, "checkout", "--quiet", "--detach");
  git(root, "clone", "--quiet", origin, dev);
  // The local merge already happened: main is one commit ahead of origin.
  git(repo, "checkout", "--quiet", "main");
  commit(repo, "local.txt", "the local merge");
  git(repo, "checkout", "--quiet", "--detach");
  const merge_sha = git(repo, "rev-parse", "main");
  const sandbox = new NoOpSandbox(join(root, "wt"));
  // Both forges push through the one shared git push (src/impl/git/base-push.ts).
  const forges: Record<string, Forge> = {
    github: new GitHubForge({} as GitHubClient, { owner: "o", name: "r" }, "factory/", "main", { postComment: async () => ({ url: null }), setStatus: async () => undefined }),
    local: new LocalForge("factory/", "main"),
  };
  const spec = { repo, base_ref: "main", merge_sha, message: "Merge origin/main into main", identity: { name: "factory", email: "f@example.com" } };
  /** A person's push to the remote base from another clone. */
  const push = (file: string, text: string) => {
    git(dev, "pull", "--quiet", "--no-rebase", "origin", "main");
    commit(dev, file, text);
    git(dev, "push", "--quiet", "origin", "main");
    return git(dev, "rev-parse", "HEAD");
  };
  return { repo, origin, sandbox, forges, spec, merge_sha, push };
}

describe.each(["github", "local"])("base push with the %s forge: fetch, merge a moved remote base, conditional push (local bare remote)", { timeout: 60_000 }, (name) => {
  it("a remote base that moved is merged into the local base first, and the merge is pushed", async () => {
    const r = remoteSetup();
    const forge = r.forges[name]!;
    const theirs = r.push("theirs.txt", "a person's change");
    const s = await r.sandbox.syncBase(r.spec);
    if (!s.synced) throw new Error("expected a clean sync");
    expect(s).toMatchObject({ remote: theirs, contains: false });
    expect(git(r.repo, "rev-parse", "main")).toBe(s.local);
    expect(git(r.repo, "rev-list", "--parents", "-n", "1", s.local).split(" ").slice(1)).toEqual([r.merge_sha, theirs]);

    await forge.pushBase!({ repo: r.repo, base_ref: "main", sha: s.local, expected_sha: s.remote });
    expect(git(r.origin, "rev-parse", "main")).toBe(s.local);
    // Pushed: the next sync finds the merge on the remote.
    expect(await r.sandbox.syncBase(r.spec)).toMatchObject({ synced: true, contains: true });
  });

  it("a remote base that did not move is pushed as the local base", async () => {
    const r = remoteSetup();
    const forge = r.forges[name]!;
    const before = git(r.origin, "rev-parse", "main");
    const s = await r.sandbox.syncBase(r.spec);
    expect(s).toMatchObject({ synced: true, local: r.merge_sha, remote: before, contains: false });
    await forge.pushBase!({ repo: r.repo, base_ref: "main", sha: r.merge_sha, expected_sha: before });
    expect(git(r.origin, "rev-parse", "main")).toBe(r.merge_sha);
  });

  it("the push is conditional on the remote base read: one that moved again is not overwritten", async () => {
    const r = remoteSetup();
    const forge = r.forges[name]!;
    const s = await r.sandbox.syncBase(r.spec);
    if (!s.synced) throw new Error("expected a clean sync");
    const again = r.push("late.txt", "pushed after the fetch");
    await expect(forge.pushBase!({ repo: r.repo, base_ref: "main", sha: s.local, expected_sha: s.remote })).rejects.toThrow(/git push failed/);
    expect(git(r.origin, "rev-parse", "main")).toBe(again);
  });

  it("a remote base that does not merge cleanly moves nothing and names the files", async () => {
    const r = remoteSetup();
    r.push("local.txt", "their version");
    const theirs = git(r.origin, "rev-parse", "main");
    const s = await r.sandbox.syncBase(r.spec);
    expect(s).toEqual({ synced: false, conflicts: ["local.txt"], remote: theirs });
    expect(git(r.repo, "rev-parse", "main")).toBe(r.merge_sha);
  });
});

describe("NoOpSandbox.pullBase (local bare remote)", { timeout: 60_000 }, () => {
  it("a local base behind origin (a PR merged on the forge) is fast-forwarded to origin's", async () => {
    const r = remoteSetup();
    // The local merge was pushed; then a PR merged on the forge moved origin past it.
    git(r.repo, "push", "--quiet", "origin", "main");
    const theirs = r.push("pr.txt", "a PR merged on GitHub");
    expect(await r.sandbox.pullBase({ repo: r.repo, base_ref: "main" })).toEqual({ pulled: true, from: r.merge_sha, to: theirs, not_updated: [] });
    expect(git(r.repo, "rev-parse", "main")).toBe(theirs);
    // Again: nothing left to pull.
    expect(await r.sandbox.pullBase({ repo: r.repo, base_ref: "main" })).toEqual({ pulled: false, local: theirs, remote: theirs, diverged: false });
  });

  it("a local base ahead of origin (its push pending) or diverged from it moves nothing", async () => {
    const r = remoteSetup();
    const before = git(r.origin, "rev-parse", "main");
    expect(await r.sandbox.pullBase({ repo: r.repo, base_ref: "main" })).toEqual({ pulled: false, local: r.merge_sha, remote: before, diverged: false });
    const theirs = r.push("pr.txt", "a PR merged on GitHub");
    expect(await r.sandbox.pullBase({ repo: r.repo, base_ref: "main" })).toEqual({ pulled: false, local: r.merge_sha, remote: theirs, diverged: true });
    expect(git(r.repo, "rev-parse", "main")).toBe(r.merge_sha);
  });
});

// The local forge's base push (merge_queue.push_base, docs/plugins/forge.md): no GitHub plugin, the factory repo's
// own origin. Compose makes it the forge only when the setting is on and origin exists (tests/local-forge.test.ts).
describe("base push with the local forge, no GitHub plugin", { timeout: 60_000 }, () => {
  it("a local merge pushes the local base to origin once the merge is recorded", async () => {
    const r = remoteSetup();
    const before = git(r.origin, "rev-parse", "main");
    const f = await setup({ forge: new LocalForge("factory/", "main"), repo: r.repo });
    f.sandbox.sync = () => ({ synced: true, local: r.merge_sha, remote: before, contains: false, not_updated: [] });
    await merge(f);
    expect(await f.store.getWorkItem(f.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    expect(await basePush(f)).toMatchObject([{ key: `push_base:${f.id}:${SHA("a")}`, args: { base_ref: "main" }, delivered: false }]);
    expect(git(r.origin, "rev-parse", "main")).toBe(before);
    const reply = (await f.store.listItemMessages(f.id)).find((m) => m.marker.startsWith("<!-- factory:local-merged:"))!;
    expect(reply.body).toContain("its push to origin is queued");

    await f.controller.tickOutbox();
    expect(git(r.origin, "rev-parse", "main")).toBe(r.merge_sha);
    expect(await basePush(f)).toMatchObject([{ delivered: true, outcome: { pushed: r.merge_sha } }]);
  });

  it("a push that fails stays pending for a retry with backoff; the merge stays merged and the item closed", async () => {
    const f = await setup({ forge: new LocalForge("factory/", "main") });
    await merge(f);
    const closed = (await f.store.getWorkItem(f.id))!;
    expect(closed).toMatchObject({ stage: "CLOSED", merge_sha: SHA("a") });
    await f.controller.tickOutbox();
    expect(f.sandbox.syncs).toHaveLength(1);
    expect(await basePush(f)).toMatchObject([{ delivered: false }]);
    f.clock.advance(cfg.retry_base_ms);
    await f.controller.tickOutbox();
    expect(f.sandbox.syncs).toHaveLength(2);
    expect(await basePush(f)).toMatchObject([{ delivered: false }]);
    expect(await f.store.getWorkItem(f.id)).toEqual(closed);
  });

  it("a local forge that does not push (the setting off or no origin) queues no push", async () => {
    const f = await setup({ forge: new LocalForge("factory/") });
    await merge(f);
    await f.controller.tickOutbox();
    expect(await f.store.getWorkItem(f.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    expect(await basePush(f)).toEqual([]);
    expect(f.sandbox.syncs).toEqual([]);
  });
});
