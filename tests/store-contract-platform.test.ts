import { describe, expect, it } from "vitest";
import type { RunId, Timestamp, UserId, WorkItemId } from "../src/shared/types.js";
import type { FactoryStore, ForgeBudget, NewAlert, WorkerProcessReport } from "../src/interfaces/factory-store.js";
import type { SourceEvent } from "../src/shared/source-adapter.js";
import { recordAction } from "../src/outbound/intents.js";
import { type SqlDriver } from "../src/state/index.js";
import { newStore, issue, system, PROJECT_KEY, OTHER_PROJECT_KEY } from "./helpers/store.js";

const LEASE = 60_000;

describe.each([{ name: "sqlite", make: newStore }])("FactoryStore contract: $name", ({ name, make: makeBackend }) => {
  const make = makeBackend;
  describe("source inbox", () => {
    const slack = "slack_thread" as const;
    const ev = (n: number): SourceEvent => ({
      kind: "item_requested",
      source: { type: slack, id: `C1/${n}`, link: `https://slack.example/C1/${n}` },
      requester: { provider: "slack", subject: "U1" },
      title: `t${n}`,
      body: `b${n}`,
    });
    async function leased(store: FactoryStore): Promise<number> {
      const r = await store.acquireListenerLease(slack, "replica-a", LEASE);
      if (!r.ok) throw new Error(r.reason);
      return r.lease.token;
    }

    it("appends in sequence order and reads back after a cursor", async () => {
      const { store } = await make();
      const token = await leased(store);
      const seqs: number[] = [];
      for (const n of [1, 2, 3]) {
        const r = await store.appendInbox({ source_type: slack, dedupe_key: `k${n}`, event: ev(n), lease_token: token });
        if (!r.ok) throw new Error(r.reason);
        expect(r.duplicate).toBe(false);
        seqs.push(r.row.seq);
      }
      expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
      expect(new Set(seqs).size).toBe(3);

      const all = await store.listInboxAfter(slack, 0, 10);
      expect(all.map((r) => r.dedupe_key)).toEqual(["k1", "k2", "k3"]);
      expect(all[0]).toMatchObject({ seq: seqs[0], source_type: slack, event: ev(1) });
      expect(typeof all[0]!.received_at).toBe("string");
      expect((await store.listInboxAfter(slack, seqs[0]!, 10)).map((r) => r.dedupe_key)).toEqual(["k2", "k3"]);
      expect((await store.listInboxAfter(slack, 0, 2)).map((r) => r.dedupe_key)).toEqual(["k1", "k2"]);
      expect(await store.listInboxAfter("github_issue", 0, 10)).toEqual([]);
    });

    it("a duplicate dedupe_key is a no-op that reports the stored row", async () => {
      const { store } = await make();
      const token = await leased(store);
      const first = await store.appendInbox({ source_type: slack, dedupe_key: "k1", event: ev(1), lease_token: token });
      const again = await store.appendInbox({ source_type: slack, dedupe_key: "k1", event: ev(2), lease_token: token });
      expect(again).toEqual({ ok: true, duplicate: true, row: first.ok && first.row });
      expect(await store.listInboxAfter(slack, 0, 10)).toHaveLength(1);
    });

    it("refuses the write without the listener lease, or with a stale token", async () => {
      const { store, clock } = await make();
      expect(await store.appendInbox({ source_type: slack, dedupe_key: "k1", event: ev(1), lease_token: 1 })).toEqual({
        ok: false, reason: "lease_lost",
      });
      const old = await leased(store);
      clock.advance(LEASE + 1);
      const b = await store.acquireListenerLease(slack, "replica-b", LEASE);
      if (!b.ok) throw new Error(b.reason);
      expect(await store.appendInbox({ source_type: slack, dedupe_key: "k1", event: ev(1), lease_token: old })).toEqual({
        ok: false, reason: "lease_lost",
      });
      expect(await store.listInboxAfter(slack, 0, 10)).toEqual([]);
      expect((await store.appendInbox({ source_type: slack, dedupe_key: "k1", event: ev(1), lease_token: b.lease.token })).ok).toBe(true);
    });
  });

  describe("listener lease", () => {
    const slack = "slack_thread" as const;

    it("one owner at a time; the token goes up on every take", async () => {
      const { store } = await make();
      const [a, b] = await Promise.all([
        store.acquireListenerLease(slack, "replica-a", LEASE),
        store.acquireListenerLease(slack, "replica-b", LEASE),
      ]);
      const won = [a, b].filter((r) => r.ok);
      expect(won).toHaveLength(1);
      const lost = [a, b].find((r) => !r.ok)!;
      expect(lost).toMatchObject({ ok: false, reason: "held", holder: { token: 1 } });
      // Another source type has its own lease.
      expect((await store.acquireListenerLease("github_issue", "replica-b", LEASE)).ok).toBe(true);
    });

    it("renew extends the lease while the token is current, even past expiry", async () => {
      const { store, clock } = await make();
      const a = await store.acquireListenerLease(slack, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      clock.advance(LEASE - 1);
      const r = await store.renewListenerLease(slack, a.lease.token, LEASE);
      expect(r).toMatchObject({ ok: true, lease: { owner: "replica-a", token: a.lease.token } });
      expect(r.ok && r.lease.expires_at).toBe(new Date(clock.now().getTime() + LEASE).toISOString());
      clock.advance(LEASE - 1);
      expect((await store.acquireListenerLease(slack, "replica-b", LEASE)).ok).toBe(false);
      // Expired but not taken: the holder can still renew (host sleep), as with run leases.
      clock.advance(10);
      expect((await store.renewListenerLease(slack, a.lease.token, LEASE)).ok).toBe(true);
    });

    it("another owner takes over after expiry; the old token is refused", async () => {
      const { store, clock } = await make();
      const a = await store.acquireListenerLease(slack, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      clock.advance(LEASE);
      const b = await store.acquireListenerLease(slack, "replica-b", LEASE);
      expect(b).toMatchObject({ ok: true, lease: { owner: "replica-b", token: a.lease.token + 1 } });
      expect(await store.renewListenerLease(slack, a.lease.token, LEASE)).toMatchObject({
        ok: false, reason: "lease_lost", holder: { owner: "replica-b" },
      });
      // A stale release changes nothing.
      await store.releaseListenerLease(slack, a.lease.token);
      expect((await store.acquireListenerLease(slack, "replica-c", LEASE)).ok).toBe(false);
    });

    it("release lets another owner take the lease at once", async () => {
      const { store } = await make();
      const a = await store.acquireListenerLease(slack, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      await store.releaseListenerLease(slack, a.lease.token);
      expect(await store.acquireListenerLease(slack, "replica-b", LEASE)).toMatchObject({ ok: true, lease: { owner: "replica-b" } });
    });
  });

  describe("sync leases (migration 39): one sync per project, keyed by name", () => {
    const NAME = `sync:github_issue:${PROJECT_KEY}`;

    it("one owner at a time; the holder's own take keeps its token; another name is its own lease", async () => {
      const { store } = await make();
      const [a, b] = await Promise.all([store.acquireSyncLease(NAME, "replica-a", LEASE), store.acquireSyncLease(NAME, "replica-b", LEASE)]);
      expect([a, b].filter((r) => r.ok)).toHaveLength(1);
      expect([a, b].find((r) => !r.ok)).toMatchObject({ ok: false, reason: "held", holder: { token: 1 } });
      const winner = (a.ok ? a : b) as Extract<typeof a, { ok: true }>;
      // The holder taking it again (a restart with the same id, a second controller in one process) keeps the token.
      expect(await store.acquireSyncLease(NAME, winner.lease.owner, LEASE)).toMatchObject({ ok: true, lease: { token: 1 } });
      expect((await store.acquireSyncLease(`sync:github_issue:${OTHER_PROJECT_KEY}`, "replica-b", LEASE)).ok).toBe(true);
      expect(await store.getSyncLease(NAME)).toMatchObject({ name: NAME, owner: winner.lease.owner, token: 1 });
      expect(await store.getSyncLease("sync:none")).toBeNull();
    });

    it("another owner takes over after expiry with token + 1; the old token's renew, release and fenced writes are refused", async () => {
      const { store, clock } = await make();
      const a = await store.acquireSyncLease(NAME, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      clock.advance(LEASE - 1);
      expect((await store.acquireSyncLease(NAME, "replica-b", LEASE)).ok).toBe(false);
      // Renew extends it while the token is current, even past expiry (host sleep), as with the listener lease.
      clock.advance(LEASE);
      expect((await store.renewSyncLease(NAME, a.lease.token, LEASE)).ok).toBe(true);
      clock.advance(LEASE);
      const b = await store.acquireSyncLease(NAME, "replica-b", LEASE);
      expect(b).toMatchObject({ ok: true, lease: { owner: "replica-b", token: a.lease.token + 1 } });
      expect(await store.renewSyncLease(NAME, a.lease.token, LEASE)).toMatchObject({ ok: false, reason: "lease_lost", holder: { owner: "replica-b" } });
      await store.releaseSyncLease(NAME, a.lease.token);
      expect((await store.acquireSyncLease(NAME, "replica-c", LEASE)).ok).toBe(false);
    });

    it("release lets another owner take it at once", async () => {
      const { store } = await make();
      const a = await store.acquireSyncLease(NAME, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      await store.releaseSyncLease(NAME, a.lease.token);
      expect(await store.acquireSyncLease(NAME, "replica-b", LEASE)).toMatchObject({ ok: true, lease: { owner: "replica-b" } });
    });

    it("a delivery claim fenced with a stale token claims nothing; the current token claims it once", async () => {
      const { store, clock } = await make();
      const { item } = await store.createWorkItem(issue(1), system);
      const target = issue(1).source;
      await store.recordItemMessage({ work_item_id: item.id, marker: "<!-- m -->", body: "b", delivery: { source_type: "github_issue", target } });
      const [row] = await store.listPendingDeliveries(["github_issue"], 10);
      const a = await store.acquireSyncLease(NAME, "replica-a", LEASE);
      if (!a.ok) throw new Error(a.reason);
      clock.advance(LEASE);
      const b = await store.acquireSyncLease(NAME, "replica-b", LEASE);
      if (!b.ok) throw new Error(b.reason);
      expect(await store.claimDelivery(row!.seq, LEASE, { name: NAME, token: a.lease.token })).toBeNull();
      expect(await store.claimDelivery(row!.seq, LEASE, { name: NAME, token: b.lease.token })).not.toBeNull();
      expect(await store.claimDelivery(row!.seq, LEASE, { name: NAME, token: b.lease.token })).toBeNull();
    });
  });

  describe("forge budget (migration 39): a newer reading wins", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 10, 8, 9, 0, s)).toISOString() as Timestamp;
    const reading = (remaining: number, updated_at: Timestamp, project = PROJECT_KEY): ForgeBudget => ({
      project, plugin: "github", remaining, limit: 5000, reset_at: at(59), updated_at,
    });

    it("stores the first reading; a newer one replaces it; an older or equal one changes nothing", async () => {
      const { store } = await make();
      expect(await store.getForgeBudget(PROJECT_KEY, "github")).toBeNull();
      expect(await store.putForgeBudget(reading(4000, at(1)))).toBe(true);
      expect(await store.putForgeBudget(reading(812, at(2)))).toBe(true);
      expect(await store.putForgeBudget(reading(4500, at(1)))).toBe(false);
      // The same write again (a handler run twice) writes nothing new.
      expect(await store.putForgeBudget(reading(812, at(2)))).toBe(false);
      expect(await store.getForgeBudget(PROJECT_KEY, "github")).toEqual(reading(812, at(2)));
      // Each project and plugin is its own row.
      expect(await store.putForgeBudget(reading(10, at(0), OTHER_PROJECT_KEY))).toBe(true);
      expect(await store.getForgeBudget(PROJECT_KEY, "github")).toEqual(reading(812, at(2)));
      expect(await store.getForgeBudget(PROJECT_KEY, "other")).toBeNull();
    });
  });

  describe("posted comment reads (issue #524): by comment ID, and in a time window", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const post = (store: FactoryStore, source_id: string, marker: string, comment_id: string) =>
      store.recordPostedComment({ source_id, marker, comment_id, url: `https://github.com/${source_id.replace("#", "/pull/")}#issuecomment-${comment_id}`, body: "b" });

    it("lists the posted records of one comment ID, oldest first; failed-only rows are left out", async () => {
      const { store, clock } = await make();
      await post(store, "slack:T1:C1:1.1", "m1", "2.2");
      clock.advance(1000);
      await post(store, "slack:T1:C1:1.1", "slack:done:2.2:", "2.2");
      await post(store, "slack:T1:C1:1.1", "m3", "3.3");
      await store.recordCommentFailure("slack:T1:C1:1.1", "m4", 1, 1000);
      const rows = await store.listPostedCommentsById("2.2");
      expect(rows.map((r) => [r.marker, r.source_id])).toEqual([["m1", "slack:T1:C1:1.1"], ["slack:done:2.2:", "slack:T1:C1:1.1"]]);
      expect(await store.listPostedCommentsById("9.9")).toEqual([]);
      expect(await store.listPostedCommentsById("")).toEqual([]);
    });

    it("lists the comments posted on one source prefix within the window, oldest first", async () => {
      const { store, clock } = await make();
      await post(store, "o/r#1", "old", "10");
      clock.advance(DAY);
      await post(store, "o/r#2", "recent", "11");
      await post(store, "x/y#2", "other repo", "12");
      // A repository whose name starts like ours is not ours.
      await post(store, "o/r2#3", "prefix lookalike", "13");
      await store.recordCommentFailure("o/r#4", "failed", 1, 1000);
      clock.advance(DAY);
      await post(store, "o/r#5", "newest", "14");
      expect((await store.listPostedComments("o/r#", 7 * DAY)).map((r) => r.marker)).toEqual(["old", "recent", "newest"]);
      // Older than the window: left out.
      expect((await store.listPostedComments("o/r#", DAY + 1)).map((r) => r.marker)).toEqual(["recent", "newest"]);
      expect(await store.listPostedComments("z/z#", 7 * DAY)).toEqual([]);
    });
  });

  describe("base pushes (RFC 0015 M8): the item's newest push_base action, as the status page reads it", () => {
    it("pending with its batch's failed tries, then pushed or a conflict once delivered; none when the merge stored none", async () => {
      const { store, clock } = await make();
      const db = (store as unknown as { db: SqlDriver }).db;
      const { item } = await store.createWorkItem(issue(1), system);
      const { item: plain } = await store.createWorkItem(issue(2), system);
      const now = clock.now().toISOString();
      const push = (sha: string) => recordAction(db, {
        action: "push_base", target: { type: "git", id: "h:main", link: "" }, work_item_id: item.id, key: `push_base:${item.id}:${sha}`,
        args: { base_ref: "main", merge_sha: sha, message: "m" },
      }, now);
      await push("a".repeat(40));
      expect(await store.getBasePush(plain.id)).toBeNull();
      expect(await store.getBasePush(item.id)).toEqual({ base_ref: "main", merge_sha: "a".repeat(40), attempts: 0, last_error: null, outcome: null, pushed_sha: null });

      const [row] = await db.all("SELECT seq FROM outbound_actions WHERE work_item_id = ?", [item.id]);
      await db.run(
        "INSERT INTO outbound_batches (id, destination, idempotency_key, state, intent_count, attempts, last_error, opened_at, flush_at) VALUES ('b1', 'git:h:main', 'b1', 'failed', 1, 2, 'rate limited', ?, ?)",
        [now, now],
      );
      await db.run("INSERT INTO outbound_batch_intents (intent_id, batch_id, commit_id, commit_count) VALUES (?, 'b1', 'c1', 1)", [`act_${Number(row!.seq)}`]);
      expect(await store.getBasePush(item.id)).toMatchObject({ attempts: 2, last_error: "rate limited", outcome: null });

      await db.run("UPDATE outbound_actions SET delivered_at = ?, delivered_ref = ? WHERE seq = ?", [now, JSON.stringify({ pushed: "c".repeat(40) }), Number(row!.seq)]);
      expect(await store.getBasePush(item.id)).toMatchObject({ outcome: "pushed", pushed_sha: "c".repeat(40) });
      // A later merge's push is the newest: a conflict once delivered.
      await push("d".repeat(40));
      await db.run("UPDATE outbound_actions SET delivered_at = ?, delivered_ref = ? WHERE intent_key = ?", [now, JSON.stringify({ conflicts: ["x"] }), `push_base:${item.id}:${"d".repeat(40)}`]);
      expect(await store.getBasePush(item.id)).toMatchObject({ merge_sha: "d".repeat(40), outcome: "conflict", pushed_sha: null, attempts: 0 });
    });

    it("a base's backlog: its pushes after its newest pushed one, with the conflicting files of its newest delivered push when that is a conflict", async () => {
      const { store, clock } = await make();
      const db = (store as unknown as { db: SqlDriver }).db;
      const now = clock.now().toISOString();
      let n = 0;
      const push = async (base: string, delivered?: { pushed: string } | { conflicts: string[] }) => {
        const { item } = await store.createWorkItem(issue(100 + ++n), system);
        const key = `push_base:${item.id}:${n}`;
        await recordAction(db, { action: "push_base", target: { type: "git", id: `h:${base}:push`, link: "" }, work_item_id: item.id, key, args: { base_ref: base, merge_sha: String(n), message: "m" } }, now);
        if (delivered) await db.run("UPDATE outbound_actions SET delivered_at = ?, delivered_ref = ? WHERE intent_key = ?", [now, JSON.stringify(delivered), key]);
      };
      const of = async (base: string) => (await store.listBasePushBacklogs()).find((b) => b.base_ref === base) ?? null;
      expect(await of("main")).toBeNull();

      await push("main", { pushed: "p" });
      expect(await of("main")).toBeNull();
      // One pending push: waiting, no conflict.
      await push("main");
      expect(await of("main")).toEqual({ base_ref: "main", waiting: 1, conflicts: null });
      // A conflict, then a pending one after it: both wait, the conflict's files named.
      await push("main", { conflicts: ["a.txt"] });
      await push("main");
      expect(await of("main")).toEqual({ base_ref: "main", waiting: 3, conflicts: ["a.txt"] });
      // A newer conflict replaces the files.
      await push("main", { conflicts: ["b.txt", "c.txt"] });
      expect(await of("main")).toEqual({ base_ref: "main", waiting: 4, conflicts: ["b.txt", "c.txt"] });
      // Another base is its own backlog.
      await push("release", { conflicts: ["r.txt"] });
      expect(await of("release")).toEqual({ base_ref: "release", waiting: 1, conflicts: ["r.txt"] });
      expect(await of("main")).toMatchObject({ waiting: 4 });
      // A push that lands on another base leaves this base's backlog as it is.
      await push("release", { pushed: "r" });
      expect(await of("release")).toBeNull();
      expect(await of("main")).toEqual({ base_ref: "main", waiting: 4, conflicts: ["b.txt", "c.txt"] });
      // A push that lands clears the base: nothing before it waits.
      await push("main", { pushed: "q" });
      expect(await of("main")).toBeNull();
    });
  });

  describe("item thread actor (migration 39)", () => {
    it("keeps the account ID of an entry from a source; the factory's own entries have none", async () => {
      const { store } = await make();
      const { item } = await store.createWorkItem(issue(1), system);
      await store.recordItemMessage({ work_item_id: item.id, marker: "github:9", body: "/approve", actor: "github:42" });
      await store.recordItemMessage({ work_item_id: item.id, marker: "<!-- factory:x -->", body: "spec" });
      const [theirs, ours] = await store.listItemMessages(item.id);
      expect(theirs).toMatchObject({ marker: "github:9", actor: "github:42" });
      expect(ours).not.toHaveProperty("actor");
    });
  });

  describe("identity links", () => {
    const slack = (subject: string) => ({ provider: "slack" as const, subject });
    const userA = "github:1" as UserId;
    const userB = "github:2" as UserId;

    it("a code links once; resolve finds the account by provider and subject; links list oldest first", async () => {
      const { store } = await make();
      await store.createLinkCode(userA, "CODEAAAAA1");
      await store.createLinkCode(userA, "CODEAAAAA2");
      expect(await store.redeemLinkCode("CODEAAAAA1", slack("U1"))).toEqual({ ok: true, user_id: userA });
      expect(await store.redeemLinkCode("CODEAAAAA1", slack("U1"))).toEqual({ ok: true, user_id: userA });
      expect(await store.redeemLinkCode("CODEAAAAA1", slack("U2"))).toEqual({ ok: false, reason: "used" });
      expect(await store.redeemLinkCode("CODEAAAAA2", slack("U2"))).toEqual({ ok: true, user_id: userA });
      expect(await store.resolveLink("slack", "U1")).toBe(userA);
      expect(await store.resolveLink("github", "U1")).toBeNull();
      expect(await store.listLinks(userA)).toEqual([slack("U1"), slack("U2")]);
    });

    it("a wrong code links nothing; an account linked to another user is refused and the code stays usable", async () => {
      const { store } = await make();
      await store.createLinkCode(userB, "CODEBBBBB1");
      expect(await store.redeemLinkCode("WRONGCODE1", slack("U1"))).toEqual({ ok: false, reason: "invalid" });
      expect(await store.redeemLinkCode("CODEBBBBB1", slack("U1"))).toEqual({ ok: true, user_id: userB });
      await store.createLinkCode(userA, "CODEAAAAA3");
      expect(await store.redeemLinkCode("CODEAAAAA3", slack("U1"))).toEqual({ ok: false, reason: "already_linked" });
      expect(await store.redeemLinkCode("CODEAAAAA3", slack("U3"))).toEqual({ ok: true, user_id: userA });
      expect(await store.resolveLink("slack", "U1")).toBe(userB);
    });
  });
  describe("settings overrides (migration 15)", () => {
    const actor = "local:owner";

    it("set stores the JSON value and one audit row; a second set replaces it and records the old value", async () => {
      const { store, clock } = await make();
      expect(await store.listSettingOverrides()).toEqual([]);
      const first = await store.setSettingOverride({ key: "workers", project: "", value: "2", actor });
      expect(first).toMatchObject({ key: "workers", project: "", old_value: null, new_value: "2", actor, at: clock.now().toISOString() });
      clock.advance(1000);
      const second = await store.setSettingOverride({ key: "workers", project: "", value: "3", actor: "local:other" });
      expect(second).toMatchObject({ old_value: "2", new_value: "3", actor: "local:other" });
      expect(second.seq).toBeGreaterThan(first.seq);
      expect(await store.listSettingOverrides()).toEqual([
        { key: "workers", project: "", value: "3", set_by: "local:other", set_at: clock.now().toISOString() },
      ]);
      expect((await store.listSettingChanges(10)).map((c) => c.new_value)).toEqual(["3", "2"]);
    });

    it("a project override is its own row; overrides list by key, then project", async () => {
      const { store } = await make();
      await store.setSettingOverride({ key: "max_attempts", project: PROJECT_KEY, value: "2", actor });
      await store.setSettingOverride({ key: "max_attempts", project: "", value: "3", actor });
      await store.setSettingOverride({ key: "lease_ms", project: "", value: "90000", actor });
      expect((await store.listSettingOverrides()).map((o) => [o.key, o.project, o.value])).toEqual([
        ["lease_ms", "", "90000"],
        ["max_attempts", "", "3"],
        ["max_attempts", PROJECT_KEY, "2"],
      ]);
    });

    it("reset deletes the override with one audit row; reset with no override writes nothing", async () => {
      const { store } = await make();
      expect(await store.resetSettingOverride({ key: "workers", project: "", actor })).toBeNull();
      expect(await store.listSettingChanges(10)).toEqual([]);
      await store.setSettingOverride({ key: "workers", project: "", value: "2", actor });
      expect(await store.resetSettingOverride({ key: "workers", project: "", actor })).toMatchObject({ old_value: "2", new_value: null });
      expect(await store.listSettingOverrides()).toEqual([]);
      expect(await store.resetSettingOverride({ key: "workers", project: "", actor })).toBeNull();
      expect((await store.listSettingChanges(10)).map((c) => [c.old_value, c.new_value])).toEqual([["2", null], [null, "2"]]);
    });

    it("history is newest first and honours the limit", async () => {
      const { store } = await make();
      for (const v of ["1", "2", "3"]) await store.setSettingOverride({ key: "workers", project: "", value: v, actor });
      expect((await store.listSettingChanges(2)).map((c) => c.new_value)).toEqual(["3", "2"]);
    });
  });

  describe("learned settings (20261111T1400-runtime-learned-settings)", () => {
    const at = "2026-03-05T00:00:00.000Z" as Timestamp;
    const learn = (expected: string | null, value: string, window_end = at) =>
      ({ project: PROJECT_KEY, key: "max_diff_lines", expected, value, evidence_run_ids: ["r1", "r2", "r3"] as RunId[], window_end, actor: "system:improver" });

    it("set stores the value with one audit row; get and list read it back", async () => {
      const { store, clock } = await make();
      expect(await store.getLearnedSetting(PROJECT_KEY, "max_diff_lines")).toBeNull();
      expect(await store.listLearnedSettings()).toEqual([]);
      const change = await store.setLearnedSetting(learn(null, "4000"));
      expect(change).toMatchObject({
        project: PROJECT_KEY, key: "max_diff_lines", old_value: null, new_value: "4000", evidence_run_ids: ["r1", "r2", "r3"], window_end: at,
        actor: "system:improver", at: clock.now().toISOString(),
      });
      const row = { project: PROJECT_KEY, key: "max_diff_lines", value: "4000", updated_at: clock.now().toISOString() };
      expect(await store.getLearnedSetting(PROJECT_KEY, "max_diff_lines")).toEqual(row);
      await store.setLearnedSetting({ ...learn(null, "7"), project: OTHER_PROJECT_KEY });
      const listed = await store.listLearnedSettings();
      expect(listed).toContainEqual(row);
      expect(listed.map((r) => r.project)).toEqual([PROJECT_KEY, OTHER_PROJECT_KEY].sort());
    });

    it("writes nothing when the stored value is not the expected one, or the window already has a row", async () => {
      const { store } = await make();
      await store.setLearnedSetting(learn(null, "4000"));
      expect(await store.setLearnedSetting(learn(null, "3000", "2026-03-06T00:00:00.000Z" as Timestamp))).toBeNull();
      expect(await store.setLearnedSetting(learn("4000", "3200"))).toBeNull();
      expect(await store.listLearnedSettingChanges(10)).toHaveLength(1);
      const next = await store.setLearnedSetting(learn("4000", "3200", "2026-03-06T00:00:00.000Z" as Timestamp));
      expect(next).toMatchObject({ old_value: "4000", new_value: "3200" });
      expect((await store.getLearnedSetting(PROJECT_KEY, "max_diff_lines"))?.value).toBe("3200");
      expect((await store.listLearnedSettingChanges(10)).map((c) => c.new_value)).toEqual(["3200", "4000"]);
    });

    it("reset deletes the value with one audit row; reset with none writes nothing", async () => {
      const { store } = await make();
      expect(await store.resetLearnedSetting({ key: "max_diff_lines", project: PROJECT_KEY, actor: "local:owner" })).toBeNull();
      await store.setLearnedSetting(learn(null, "4000"));
      expect(await store.resetLearnedSetting({ key: "max_diff_lines", project: PROJECT_KEY, actor: "local:owner" })).toMatchObject({
        old_value: "4000", new_value: null, evidence_run_ids: [], window_end: null, actor: "local:owner",
      });
      expect(await store.getLearnedSetting(PROJECT_KEY, "max_diff_lines")).toBeNull();
      expect((await store.listLearnedSettingChanges(10)).map((c) => c.new_value)).toEqual([null, "4000"]);
    });
  });

  describe("worker processes (migration 19)", () => {
    const report = (over: Partial<WorkerProcessReport> = {}): WorkerProcessReport => ({
      process_id: "host-a:42", pid: 42, host: "host-a", slots: 2, max_slots: 4, busy: 1, index_base: 0,
      started_at: "2026-01-01T00:00:00.000Z" as Timestamp, ...over,
    });

    it("a report is stored with reported_at = now; a repeat write for the same process replaces the row", async () => {
      const { store, clock } = await make();
      expect(await store.listWorkerProcesses(LEASE)).toEqual([]);
      const first = await store.reportWorkerProcess(report());
      expect(first).toEqual({ ...report(), reported_at: clock.now().toISOString() });
      clock.advance(1000);
      await store.reportWorkerProcess(report({ slots: 3, busy: 3 }));
      expect(await store.listWorkerProcesses(LEASE)).toEqual([{ ...report({ slots: 3, busy: 3 }), reported_at: clock.now().toISOString() }]);
    });

    it("lists one row per process, by host then pid; a row older than max_age_ms is not listed", async () => {
      const { store, clock } = await make();
      await store.reportWorkerProcess(report({ process_id: "host-b:7", host: "host-b", pid: 7 }));
      clock.advance(LEASE / 2);
      await store.reportWorkerProcess(report({ process_id: "host-a:9", pid: 9 }));
      await store.reportWorkerProcess(report());
      expect((await store.listWorkerProcesses(LEASE)).map((p) => p.process_id)).toEqual(["host-a:9", "host-a:42", "host-b:7"]);
      clock.advance(LEASE / 2);
      // host-b:7 is exactly LEASE old: still live.
      expect(await store.listWorkerProcesses(LEASE)).toHaveLength(3);
      clock.advance(1);
      expect((await store.listWorkerProcesses(LEASE)).map((p) => p.process_id)).toEqual(["host-a:9", "host-a:42"]);
    });

    it("remove deletes only that process's row; removing again reports false", async () => {
      const { store } = await make();
      await store.reportWorkerProcess(report());
      await store.reportWorkerProcess(report({ process_id: "host-a:9", pid: 9 }));
      expect(await store.removeWorkerProcess("host-a:42")).toBe(true);
      expect(await store.removeWorkerProcess("host-a:42")).toBe(false);
      expect((await store.listWorkerProcesses(LEASE)).map((p) => p.process_id)).toEqual(["host-a:9"]);
    });

    it("concurrent first writes for one process leave one row", async () => {
      const { store } = await make();
      await Promise.all([store.reportWorkerProcess(report({ busy: 0 })), store.reportWorkerProcess(report({ busy: 2 }))]);
      const rows = await store.listWorkerProcesses(LEASE);
      expect(rows).toHaveLength(1);
      expect([0, 2]).toContain(rows[0]!.busy);
    });
  });
  describe("alerts (migration 36)", () => {
    const HOUR = 3_600_000;
    const alert = (over: Partial<NewAlert> = {}): NewAlert => ({
      pattern: "repeated_error", pattern_key: "repeated_error:abc", error_code: "checks_failed", count: 3, detail: "boom", ...over,
    });

    it("stores an alert with its fields; the same pattern inside the dedupe window stores none", async () => {
      const { store, clock } = await make();
      expect(await store.listAlerts({ limit: 10 })).toEqual([]);
      const first = await store.recordAlert(alert(), 6 * HOUR);
      expect(first).toMatchObject({ created: true, alert: { ...alert(), created_at: clock.now().toISOString() } });
      clock.advance(6 * HOUR - 1);
      expect(await store.recordAlert(alert({ count: 4 }), 6 * HOUR)).toEqual({ created: false });
      // Another pattern is its own; a null detail round-trips.
      const other = await store.recordAlert(alert({ pattern: "zero_tokens", pattern_key: "zero_tokens", detail: null }), 6 * HOUR);
      expect(other).toMatchObject({ created: true, alert: { pattern: "zero_tokens", detail: null } });
      expect((await store.listAlerts({ limit: 10 })).map((a) => a.pattern_key)).toEqual(["zero_tokens", "repeated_error:abc"]);
    });

    it("the same pattern stores again once the window has passed; newest first, limit honoured", async () => {
      const { store, clock } = await make();
      await store.recordAlert(alert(), 6 * HOUR);
      clock.advance(6 * HOUR);
      const again = await store.recordAlert(alert({ count: 7 }), 6 * HOUR);
      expect(again).toMatchObject({ created: true, alert: { count: 7 } });
      expect((await store.listAlerts({ limit: 10 })).map((a) => a.count)).toEqual([7, 3]);
      expect((await store.listAlerts({ limit: 1 })).map((a) => a.count)).toEqual([7]);
    });

    it("concurrent records of one pattern leave one alert", async () => {
      const { store } = await make();
      const results = await Promise.all([store.recordAlert(alert(), 6 * HOUR), store.recordAlert(alert(), 6 * HOUR)]);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await store.listAlerts({ limit: 10 })).toHaveLength(1);
    });

    it("dismissAlert records the time and the actor ID on the pattern, once per alert; an unknown id is null", async () => {
      const { store, clock } = await make();
      const r = await store.recordAlert(alert(), 6 * HOUR);
      const id = r.created ? r.alert.id : "";
      expect(await store.dismissAlert("al_nope", "local:owner" as UserId)).toBeNull();
      clock.advance(60_000);
      const at = clock.now().toISOString();
      expect(await store.dismissAlert(id, "local:owner" as UserId)).toEqual({ pattern_key: "repeated_error:abc", dismissed: true, dismissed_at: at });
      clock.advance(60_000);
      expect(await store.dismissAlert(id, "local:other" as UserId)).toEqual({ pattern_key: "repeated_error:abc", dismissed: false, dismissed_at: at });
      expect(await store.listAlertDismissals(at as Timestamp)).toEqual([{ pattern_key: "repeated_error:abc", dismissed_at: at, dismissed_by: "local:owner" }]);
      expect(await store.listAlertDismissals(clock.now().toISOString() as Timestamp)).toEqual([]);
      expect((await store.listAlerts({ limit: 10 }))[0]).toMatchObject({ id, dismissed_at: at });
    });

    it("a dismissal newer than the pattern's last alert lifts its dedupe window once", async () => {
      const { store, clock } = await make();
      const first = await store.recordAlert(alert(), 6 * HOUR);
      clock.advance(60_000);
      await store.dismissAlert(first.created ? first.alert.id : "", "local:owner" as UserId);
      clock.advance(60_000);
      const results = await Promise.all([store.recordAlert(alert({ count: 5 }), 6 * HOUR), store.recordAlert(alert({ count: 5 }), 6 * HOUR)]);
      expect(results.filter((x) => x.created)).toHaveLength(1);
      clock.advance(60_000);
      expect(await store.recordAlert(alert({ count: 6 }), 6 * HOUR)).toEqual({ created: false });
      const [newest] = await store.listAlerts({ limit: 1 });
      // The new alert is newer than the dismissal: its alarm shows again.
      expect(newest!.count).toBe(5);
      expect(Date.parse(newest!.created_at)).toBeGreaterThan(Date.parse(newest!.dismissed_at!));
    });
  });

  // App command requests (issue #245, migration 23 on both backends).
  describe("dependency edges keep the issue updated_at they were read at (migrations 32 and 33)", () => {
    const T1 = "2026-11-07T10:00:00.000Z" as Timestamp;
    const T2 = "2026-11-07T11:00:00.000Z" as Timestamp;

    it("replaceDependencyEdges with read_at records it on every edge and on the item; without it both stay", async () => {
      const { store } = await make();
      const a = (await store.createWorkItem(issue(1), system)).item.id;
      expect(await store.dependencyLinksReadAt(a)).toBeNull();
      const plain = await store.replaceDependencyEdges(a, [{ depends_on: "o/r#2", kind: "depends_on" }]);
      expect(plain.map((e) => e.source_updated_at)).toEqual([null]);

      const read = await store.replaceDependencyEdges(a, [{ depends_on: "o/r#2", kind: "depends_on" }, { depends_on: "o/r#3", kind: "sub_issue" }], T1);
      expect(read.map((e) => [e.depends_on, e.source_updated_at])).toEqual([["o/r#2", T1], ["o/r#3", T1]]);
      expect(await store.dependencyLinksReadAt(a)).toBe(T1);
      expect((await store.listDependencyEdges({ work_item_id: a })).map((e) => e.source_updated_at)).toEqual([T1, T1]);

      // No links: the item still records when they were read.
      await store.replaceDependencyEdges(a, [], T2);
      expect(await store.listDependencyEdges({ work_item_id: a })).toEqual([]);
      expect(await store.dependencyLinksReadAt(a)).toBe(T2);
      await store.replaceDependencyEdges(a, []);
      expect(await store.dependencyLinksReadAt(a)).toBe(T2);
    });

    it("markDependencyLinksStale clears the item's read time, twice as once", async () => {
      const { store } = await make();
      const a = (await store.createWorkItem(issue(1), system)).item.id;
      await store.replaceDependencyEdges(a, [{ depends_on: "o/r#2", kind: "depends_on" }], T1);
      await store.markDependencyLinksStale(a);
      await store.markDependencyLinksStale(a);
      expect(await store.dependencyLinksReadAt(a)).toBeNull();
      // The edges keep the time they were read at.
      expect((await store.listDependencyEdges({ work_item_id: a })).map((e) => e.source_updated_at)).toEqual([T1]);
    });
  });

  describe("command proposals (SQLite 43)", () => {
    const row = (idx: number, over: Partial<{ proposal_id: string; args: string }> = {}) => ({
      proposal_id: over.proposal_id ?? "prop_a", idx, work_item_id: "wi_1" as WorkItemId, command: "approve" as const,
      args: over.args ?? "", author_id: "slack:U0ALICE",
    });

    it("stores one pending row per (proposal, index); the same rows again write nothing new", async () => {
      const { store, clock } = await make();
      expect(await store.recordCommandProposals([row(0, { args: "ship it" }), row(1)])).toBe(2);
      expect(await store.recordCommandProposals([row(0, { args: "changed" }), row(1)])).toBe(0);
      expect(await store.listCommandProposals("prop_a")).toEqual([
        { ...row(0, { args: "ship it" }), status: "pending", answered_by: null, refusal: null, created_at: clock.now().toISOString(), answered_at: null },
        { ...row(1), status: "pending", answered_by: null, refusal: null, created_at: clock.now().toISOString(), answered_at: null },
      ]);
      // A new index of the same proposal, and another proposal, are stored beside them.
      expect(await store.recordCommandProposals([row(1), row(2), row(0, { proposal_id: "prop_b" })])).toBe(2);
      expect((await store.listCommandProposals("prop_a")).map((r) => r.idx)).toEqual([0, 1, 2]);
      expect(await store.listCommandProposals("prop_none")).toEqual([]);
    });

    it("an answer is conditional on the stored status: a second claim of a row changes nothing", async () => {
      const { store, clock } = await make();
      await store.recordCommandProposals([row(0), row(1)]);
      clock.advance(1000);
      const claim = { proposal_id: "prop_a", idx: 0, from: "pending" as const, to: "applied" as const, answered_by: "github:1" };
      expect(await store.answerCommandProposal(claim)).toBe(true);
      expect(await store.answerCommandProposal({ ...claim, answered_by: "github:2" })).toBe(false);
      expect(await store.answerCommandProposal({ ...claim, from: "applied", to: "refused", refusal: "the item is closed" })).toBe(true);
      expect(await store.answerCommandProposal({ ...claim, idx: 1, to: "cancelled" })).toBe(true);
      expect((await store.listCommandProposals("prop_a")).map((r) => [r.idx, r.status, r.answered_by, r.refusal, r.answered_at])).toEqual([
        [0, "refused", "github:1", "the item is closed", clock.now().toISOString()],
        [1, "cancelled", "github:1", null, clock.now().toISOString()],
      ]);
    });
  });

  describe("golden fingerprints (SQLite 44, design 06-measurement)", () => {
    const verdict = (fingerprint: string, v: "pass" | "regression", pass_rate: number, failing_cases: string[] = []) => ({
      entity_id: "skill/tests-first", fingerprint, verdict: v, pass_rate, failing_cases,
    });

    it("an entity never evaluated reads as null; a pass is its last verdict and its base", async () => {
      const { store, clock } = await make();
      expect(await store.getGoldenFingerprint("skill/tests-first")).toBeNull();
      const stored = await store.recordGoldenVerdict(verdict("fp1", "pass", 0.75));
      expect(stored).toEqual({ ...verdict("fp1", "pass", 0.75), base_fingerprint: "fp1", base_rate: 0.75, at: clock.now().toISOString() });
      expect(await store.getGoldenFingerprint("skill/tests-first")).toEqual(stored);
      expect(await store.getGoldenFingerprint("skill/other")).toBeNull();
    });

    it("a regression replaces the last verdict and keeps the base; a later pass moves the base", async () => {
      const { store, clock } = await make();
      await store.recordGoldenVerdict(verdict("fp1", "pass", 1));
      clock.advance(1000);
      expect(await store.recordGoldenVerdict(verdict("fp2", "regression", 0, ["643"]))).toEqual({
        ...verdict("fp2", "regression", 0, ["643"]), base_fingerprint: "fp1", base_rate: 1, at: clock.now().toISOString(),
      });
      // The same verdict again (another replica) leaves one row, unchanged.
      expect((await store.recordGoldenVerdict(verdict("fp2", "regression", 0, ["643"]))).base_fingerprint).toBe("fp1");
      const moved = await store.recordGoldenVerdict(verdict("fp3", "pass", 0.5));
      expect([moved.fingerprint, moved.verdict, moved.base_fingerprint, moved.base_rate, moved.failing_cases]).toEqual(["fp3", "pass", "fp3", 0.5, []]);
    });
  });

  describe("app command requests (migration 23)", () => {
    const owner = "github:1" as UserId;
    const req = (key: string, over: { command?: string; args?: Record<string, unknown> } = {}) => ({
      key, actor: owner, command: over.command ?? "approve", args: over.args ?? { work_item_id: "wi_1" },
    });

    it("record stores a pending request; the same key again stores nothing and reports the first", async () => {
      const { store, clock } = await make();
      const first = await store.recordAppCommandRequest(req("k1", { args: { work_item_id: "wi_1", note: "small" } }));
      expect(first).toEqual({
        created: true,
        request: {
          seq: first.request.seq, key: "k1", actor: owner, command: "approve", args: { work_item_id: "wi_1", note: "small" },
          created_at: clock.now().toISOString(), handled_at: null, refusal: null, refusal_code: null,
        },
      });
      const again = await store.recordAppCommandRequest(req("k1", { command: "reject" }));
      expect(again).toEqual({ created: false, request: first.request });
      expect(await store.getAppCommandRequest(first.request.seq)).toEqual(first.request);
      expect(await store.getAppCommandRequest(first.request.seq + 1000)).toBeNull();
    });

    it("each request's seq is greater than the ones recorded before it", async () => {
      const { store } = await make();
      const seqs: number[] = [];
      for (const k of ["a", "b", "c", "d"]) seqs.push((await store.recordAppCommandRequest(req(k))).request.seq);
      expect(seqs).toEqual([...new Set(seqs)].sort((x, y) => x - y));
    });

    it("a conditional mark sets handled_at and the refusal once; a second mark changes nothing", async () => {
      const { store, clock } = await make();
      const { request } = await store.recordAppCommandRequest(req("k1"));
      clock.advance(1000);
      const markedAt = clock.now().toISOString();
      expect(await store.markAppCommandRequest(request.seq, "`approve` was not applied: no.")).toBe(true);
      clock.advance(1000);
      expect(await store.markAppCommandRequest(request.seq, null)).toBe(false);
      expect(await store.markAppCommandRequest(request.seq, "other")).toBe(false);
      expect(await store.getAppCommandRequest(request.seq)).toEqual({
        ...request, handled_at: markedAt, refusal: "`approve` was not applied: no.",
      });
      // An applied request keeps a null refusal; an unknown seq marks nothing.
      const applied = (await store.recordAppCommandRequest(req("k2"))).request;
      expect(await store.markAppCommandRequest(applied.seq, null)).toBe(true);
      expect(await store.getAppCommandRequest(applied.seq)).toMatchObject({ handled_at: clock.now().toISOString(), refusal: null });
      expect(await store.markAppCommandRequest(applied.seq + 1000, null)).toBe(false);
    });

    it("two concurrent marks of one request: exactly one wins", async () => {
      const { store } = await make();
      const { request } = await store.recordAppCommandRequest(req("k1"));
      const r = await Promise.all([store.markAppCommandRequest(request.seq, "a"), store.markAppCommandRequest(request.seq, "b")]);
      expect(r.filter(Boolean)).toHaveLength(1);
      const stored = (await store.getAppCommandRequest(request.seq))!;
      expect(stored.refusal).toBe(r[0] ? "a" : "b");
    });

    it("the per-item read lists one item's requests, handled or not, oldest first, the newest `limit`", async () => {
      const { store } = await make();
      const a = (await store.recordAppCommandRequest(req("a", { args: { work_item_id: "wi_1", note: "n" } }))).request;
      await store.recordAppCommandRequest(req("other", { args: { work_item_id: "wi_10" } }));
      // `_` and `%` in an id are matched literally, not as LIKE wildcards.
      await store.recordAppCommandRequest(req("wild", { args: { work_item_id: "wiX1" } }));
      await store.recordAppCommandRequest(req("pct", { args: { work_item_id: "%" } }));
      const b = (await store.recordAppCommandRequest(req("b", { command: "reject", args: { note: "x", work_item_id: "wi_1" } }))).request;
      await store.markAppCommandRequest(a.seq, "no");
      const c = (await store.recordAppCommandRequest(req("c"))).request;
      const got = await store.listAppCommandRequestsForItem("wi_1" as WorkItemId, 10);
      expect(got.map((r) => r.key)).toEqual(["a", "b", "c"]);
      expect(got[0]).toMatchObject({ seq: a.seq, refusal: "no" });
      expect(got[0]!.handled_at).not.toBeNull();
      expect((await store.listAppCommandRequestsForItem("wi_1" as WorkItemId, 2)).map((r) => r.seq)).toEqual([b.seq, c.seq]);
      expect(await store.listAppCommandRequestsForItem("wi_1" as WorkItemId, 0)).toEqual([]);
      expect(await store.listAppCommandRequestsForItem("wi_nope" as WorkItemId, 10)).toEqual([]);
      expect((await store.listAppCommandRequestsForItem("%" as WorkItemId, 10)).map((r) => r.key)).toEqual(["pct"]);
    });

    it("the item's commands: CLI (args.item) and dashboard (args.work_item_id) rows oldest first, never another item's or a comment's", async () => {
      const { store } = await make();
      const base = { actor: "local:me" as UserId, command: "revise" };
      await store.appendCliCommand({ ...base, key: "cli:a", args: { item: "wi_1", text: "t" } });
      await store.recordAppCommandRequest(req("b", { args: { work_item_id: "wi_1", note: "n" } }));
      await store.appendCliCommand({ ...base, key: "cli:other", args: { item: "wi_10" } });
      await store.appendCliCommand({ ...base, key: "github:1", args: { item: "wi_1" } });
      await store.appendCliCommand({ ...base, key: "cli:pct", args: { item: "%" } });
      expect((await store.listItemCommands("wi_1" as WorkItemId, 10)).map((c) => [c.key, c.origin])).toEqual([["cli:a", "cli"], ["b", "app"]]);
      expect((await store.listItemCommands("wi_1" as WorkItemId, 1)).map((c) => c.key)).toEqual(["b"]);
      expect((await store.listItemCommands("%" as WorkItemId, 10)).map((c) => c.key)).toEqual(["cli:pct"]);
    });
  });

});
