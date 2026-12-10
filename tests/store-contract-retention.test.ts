import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HostSleep, RunKind, Timestamp, UserId, WorkItemId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { type SqlDriver } from "../src/state/index.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore, human, issue, system, w1, w2 } from "./helpers/store.js";

const LEASE = 60_000;

describe.each([{ name: "sqlite", make: newStore }])("FactoryStore contract: $name", ({ name, make: makeBackend }) => {
  const make = makeBackend;
  describe("retention (design 08-retention)", () => {
    const DAY = 86_400_000;
    const ALL_KINDS: RunKind[] = ["triage", "implement", "review", "update", "resolve"];
    const finished = { status: "succeeded" as const, summary: "", data: {} };
    /** The store's SQL driver, for rows only an old schema wrote (a request from before the command tables merged). */
    const dbOf = (store: FactoryStore) => (store as unknown as { db: SqlDriver }).db;

    it("pruneDeliveredOutbox deletes delivered rows past the cutoff, at most limit per call; an undelivered row stays at any age", async () => {
      const { store, clock } = await make();
      const { item } = await store.createWorkItem(issue(1), system);
      for (const m of ["a", "b", "c", "pending"]) {
        await store.recordItemMessage({ work_item_id: item.id, marker: `<!-- ${m} -->`, body: m, delivery: { source_type: "github_issue", target: issue(1).source } });
      }
      const rows = await store.listPendingDeliveries(["github_issue"], 10);
      for (const row of rows.slice(0, 3)) await store.finishDelivery(row.seq, (await store.claimDelivery(row.seq, LEASE))!, null);
      // Delivered but not old yet: nothing goes.
      expect(await store.pruneDeliveredOutbox(30 * DAY, 2)).toMatchObject({ outbound_intents: 0 });
      clock.advance(400 * DAY);
      expect(await store.pruneDeliveredOutbox(30 * DAY, 2)).toMatchObject({ outbound_intents: 2 });
      expect(await store.pruneDeliveredOutbox(30 * DAY, 2)).toMatchObject({ outbound_intents: 1 });
      // Run twice: nothing more, no error; the undelivered row is still there to send.
      expect(await store.pruneDeliveredOutbox(30 * DAY, 2)).toMatchObject({ outbound_intents: 0 });
      expect((await store.listPendingDeliveries(["github_issue"], 10)).map((r) => r.seq)).toEqual([rows[3]!.seq]);
    });

    it("pruneHandledCommands deletes old commands the cursor passed; an unread, mirror-pending or unhandled app row stays", async () => {
      const { store, clock } = await make();
      const cmd = (key: string, mirror = false) => store.appendCliCommand({ key, actor: "local:me", command: "approve", args: {}, ...(mirror ? { mirror } : {}) });
      await cmd("cli:read");
      await cmd("cli:mirror", true);
      const handled = (await store.recordAppCommandRequest({ key: "app:handled", actor: "local:me" as UserId, command: "approve", args: {} })).request;
      await store.recordAppCommandRequest({ key: "app:open", actor: "local:me" as UserId, command: "approve", args: {} });
      await store.markAppCommandRequest(handled.seq, null);
      const last = (await store.listCliCommandsAfter(0, 10)).at(-1)!;
      expect(await store.advanceCursor("commands", null, String(last.seq))).toBe(true);
      await cmd("cli:unread");
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 0 });
      clock.advance(31 * DAY);
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 2 });
      const keys = async () => (await store.listCliCommandsAfter(0, 10)).map((c) => c.key);
      expect(await keys()).toEqual(["cli:mirror", "app:open", "cli:unread"]);
      expect(await store.getAppCommandRequest("app:handled")).toBeNull();
      // Once mirrored it goes; a second pass deletes nothing.
      await store.markCliCommandMirrored("cli:mirror");
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 1 });
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 0 });
      expect(await keys()).toEqual(["app:open", "cli:unread"]);
    });

    it("a handled app request from before the merge stays until its app:<seq> command row is gone", async () => {
      const { store, clock } = await make();
      const at = clock.now().toISOString();
      const db = dbOf(store);
      await db.run(
        `INSERT INTO inbound_commands (id, origin, command_key, actor, command, args, created_at, handled_at, legacy_table, legacy_seq)
         VALUES ('cmd_old', 'app', 'app:uuid-7', 'local:me', 'approve', '{}', ?, ?, 'app_command_requests', 7)`,
        [at, at],
      );
      // Its command row, copied from command_inbox, still waiting for the mirror.
      await db.run(
        `INSERT INTO inbound_commands (id, origin, command_key, actor, command, args, created_at, mirror, legacy_table, legacy_seq)
         VALUES ('cmd_old_row', 'app', 'app:7', 'local:me', 'approve', '{}', ?, 1, 'command_inbox', 3)`,
        [at],
      );
      const last = (await store.listCliCommandsAfter(0, 10)).at(-1)!;
      await store.advanceCursor("commands", null, String(last.seq));
      clock.advance(31 * DAY);
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 0 });
      await store.markCliCommandMirrored("app:7");
      // The command row goes first; its request waits for the next pass.
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 1 });
      expect((await store.listCliCommandsAfter(0, 10)).map((c) => c.key)).toEqual(["app:uuid-7"]);
      expect(await store.pruneHandledCommands(30 * DAY, 100)).toEqual({ inbound_commands: 1 });
      expect(await store.listCliCommandsAfter(0, 10)).toEqual([]);
    });

    it("listClaimDecisionsSince lists every item's claim decisions written at or after a time, oldest first", async () => {
      const { store, clock } = await make();
      const ids: WorkItemId[] = [];
      for (const n of [1, 2]) {
        const { item } = await store.createWorkItem(issue(n), system);
        await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "x", patch: { stage: "RUNNING", files_to_change: ["src/worker/runner.ts"], allowed_paths: ["src/worker/"] } });
        await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: `${n}:implement` } });
        clock.advance(1_000);
        ids.push(item.id);
      }
      const before = clock.now().toISOString() as Timestamp;
      await claimNext(store, clock, w1, ALL_KINDS);
      // claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e (Run scheduler records claim decisions) lands; only claimRun records claim decisions today.
      expect(await store.claimRun({ worker_id: w1, kinds: ALL_KINDS, lease_ms: LEASE })).toBeNull();
      const since = await store.listClaimDecisionsSince(before);
      expect(since.find((d) => d.work_item_id === ids[1])).toMatchObject({ decision: "held", shared: [{ path: "src/worker/runner.ts" }] });
      clock.advance(1_000);
      expect(await store.listClaimDecisionsSince(clock.now().toISOString() as Timestamp)).toEqual([]);
    });

    it("pruneHistory keeps a claim decision of a queued or running run at any age; finished runs', host sleeps and alerts go", async () => {
      const { store, clock } = await make();
      const held = async (n: number) => {
        const { item } = await store.createWorkItem(issue(n), system);
        await store.transition({
          id: item.id, expected_version: 1, actor: system, reason: "x",
          patch: { stage: "RUNNING", files_to_change: ["src/worker/runner.ts"], allowed_paths: ["src/worker/"] },
        });
        await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: `${n}:implement` } });
        clock.advance(1_000);
        return item.id;
      };
      const a = await held(1);
      const b = await held(2);
      const first = (await claimNext(store, clock, w1, ALL_KINDS))!;
      // claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e (Run scheduler records claim decisions) lands; only claimRun records claim decisions today.
      expect(await store.claimRun({ worker_id: w1, kinds: ALL_KINDS, lease_ms: LEASE })).toBeNull();
      expect(await store.listClaimDecisions(b)).toHaveLength(1);
      await store.recordHostSleep({ worker_id: w1, woke_at: clock.now().toISOString() as Timestamp, gap_ms: 120_000, run_id: null });
      await store.recordAlert({ pattern: "repeated_error", pattern_key: "k", error_code: "x", count: 3, detail: null }, 6 * 3_600_000);

      clock.advance(400 * DAY);
      const r = await store.pruneHistory(90 * DAY, 100);
      expect(r).toMatchObject({ worker_host_sleeps: 1, controller_alerts: 1 });
      expect(await store.listClaimDecisions(b)).toHaveLength(1);
      // Running, still kept; finished, it goes.
      await store.completeRun(first.id, first.lease!.token, finished);
      const second = (await claimNext(store, clock, w1, ALL_KINDS))!;
      expect(second.work_item_id).toBe(b);
      clock.advance(400 * DAY);
      await store.pruneHistory(90 * DAY, 100);
      expect(await store.listClaimDecisions(a)).toEqual([]);
      expect(await store.listClaimDecisions(b)).toHaveLength(1);
      await store.completeRun(second.id, second.lease!.token, finished);
      expect((await store.pruneHistory(90 * DAY, 100)).controller_claim_decisions).toBe(1);
      expect(await store.listClaimDecisions(b)).toEqual([]);
      expect(await store.pruneHistory(90 * DAY, 100)).toMatchObject({ controller_claim_decisions: 0, worker_host_sleeps: 0, controller_alerts: 0 });
    });

    it("an alert inside the alarm dedupe window stays at any retention above 0", async () => {
      const { store, clock } = await make();
      await store.recordAlert({ pattern: "repeated_error", pattern_key: "k", error_code: "x", count: 3, detail: null }, 6 * 3_600_000);
      clock.advance(6 * 3_600_000 - 1);
      expect((await store.pruneHistory(1, 100)).controller_alerts).toBe(0);
      clock.advance(2);
      expect((await store.pruneHistory(1, 100)).controller_alerts).toBe(1);
    });

    it("state_changes, verdicts, runs and the pause history are never deleted", async () => {
      const { store, clock } = await make();
      const { item } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "o/r#1:triage" } });
      await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "x", patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", change_ref: "9" } });
      const v = await store.recordVerdict({
        id: item.id, expected_version: 2, actor: human, verdict: "accept", severity: "none", reason: null, comment_id: "c1", target: "pr", implicit: false, pr_head: null,
      });
      expect(v.ok).toBe(true);
      await store.recordEndedPause({ name: "model_stall", started_at: "2026-01-01T00:00:00.000Z" as Timestamp, ended_at: "2026-01-01T01:00:00.000Z" as Timestamp });
      const kept = ["controller_state_changes", "controller_verdicts", "worker_runs", "controller_pause_history"];
      const counts = async () => Object.fromEntries((await store.listTables()).filter((t) => kept.includes(t.name)).map((t) => [t.name, t.rows]));
      const before = await counts();
      expect(Object.values(before).every((n) => n > 0)).toBe(true);
      clock.advance(4000 * DAY);
      await store.pruneDeliveredOutbox(1, 1000);
      await store.pruneHandledCommands(1, 1000);
      await store.pruneHistory(1, 1000);
      expect(await counts()).toEqual(before);
    });

    it("the base push, handoff and posted-comment lookups use their indexes, not a table scan", async () => {
      const { store } = await make();
      const plan = async (sql: string) => (await dbOf(store).all(`EXPLAIN QUERY PLAN ${sql}`, ["x"])).map((r) => String(r.detail)).join("; ");
      // The store's queries, as getBasePush, listHandoffs and the reactions' comment lookup send them.
      expect(await plan("SELECT seq, args, delivered_ref FROM outbound_actions WHERE action = 'push_base' AND work_item_id = ? ORDER BY seq DESC LIMIT 1"))
        .toMatch(/SEARCH outbound_actions USING INDEX outbound_actions_item \(work_item_id=\? AND action=\?\)/);
      expect(await plan("SELECT * FROM controller_handoffs WHERE work_item_id = ? ORDER BY at, rowid"))
        .toMatch(/SEARCH controller_handoffs USING INDEX controller_handoffs_item \(work_item_id=\?\)/);
      expect(await plan("SELECT * FROM outbound_deliveries WHERE comment_id = ? ORDER BY created_at, updated_at, marker"))
        .toMatch(/SEARCH outbound_deliveries USING INDEX outbound_deliveries_comment \(comment_id=\?\)/);
    });

    it("pruneHistory deletes authz_audit rows older than the cutoff; a recent one stays", async () => {
      const { store, clock } = await make();
      const decide = (principal: string) => store.recordOwnerDecision({ principal: principal as UserId, action: "approve_spec", allow: true, reason: "allowed" });
      await decide("local:old");
      clock.advance(60 * DAY);
      await decide("local:recent");
      clock.advance(31 * DAY);
      expect((await store.pruneHistory(90 * DAY, 100)).authz_audit).toBe(1);
      expect(await dbOf(store).all("SELECT principal FROM authz_audit")).toEqual([{ principal: "local:recent" }]);
      expect((await store.pruneHistory(90 * DAY, 100)).authz_audit).toBe(0);
    });

    it("pruneDeliveredOutbox deletes old delivered actions but each item's newest push_base, and only the batch rows no kept action uses", async () => {
      const { store, clock } = await make();
      const db = dbOf(store);
      const items = [(await store.createWorkItem(issue(1), system)).item.id, (await store.createWorkItem(issue(2), system)).item.id];
      const at = () => clock.now().toISOString();
      /** One action in its own sent batch; returns its seq. */
      const action = async (item: string | null, kind: string, delivered: boolean, args = "{}") => {
        await db.run(
          "INSERT INTO outbound_actions (work_item_id, source_type, target, action, args, created_at, delivered_at, delivered_ref) VALUES (?, 'git', 'x', ?, ?, ?, ?, ?)",
          [item, kind, args, at(), delivered ? at() : null, delivered && kind === "push_base" ? JSON.stringify({ pushed: "abc" }) : null],
        );
        const [row] = await db.all("SELECT MAX(seq) AS seq FROM outbound_actions");
        const seq = Number(row!.seq), batch = `b_${seq}`;
        await db.run(
          "INSERT INTO outbound_batches (id, destination, idempotency_key, state, intent_count, attempts, opened_at, flush_at, sent_at) VALUES (?, 'git:x', ?, ?, 1, 2, ?, ?, ?)",
          [batch, batch, delivered ? "sent" : "open", at(), at(), delivered ? at() : null],
        );
        await db.run("INSERT INTO outbound_batch_intents (intent_id, batch_id, commit_id, commit_count) VALUES (?, ?, 'c', 1)", [`act_${seq}`, batch]);
        return seq;
      };
      const base = (n: number) => JSON.stringify({ base_ref: "main", merge_sha: `sha${n}` });
      const oldBase = await action(items[0]!, "push_base", true, base(1));
      const newestBase = await action(items[0]!, "push_base", true, base(2));
      const otherBase = await action(items[1]!, "push_base", true, base(3));
      const status = await action(items[0]!, "status", true);
      const pending = await action(null, "post", false);
      clock.advance(10 * DAY);
      const recent = await action(items[1]!, "status", true);
      // Every comment record stays (decision 2: deliveries are kept).
      await store.recordPostedComment({ source_id: "o/r#1", marker: "<!-- m -->", comment_id: "c1", url: null, body: "b" });
      clock.advance(25 * DAY);

      expect(await store.pruneDeliveredOutbox(30 * DAY, 100)).toMatchObject({ outbound_actions: 2, outbound_batch_intents: 2, outbound_batches: 2 });
      const left = (await db.all("SELECT seq FROM outbound_actions ORDER BY seq")).map((r) => Number(r.seq));
      expect(left).toEqual([newestBase, otherBase, pending, recent]);
      expect(left).not.toContain(oldBase);
      expect(left).not.toContain(status);
      const batches = (await db.all("SELECT batch_id FROM outbound_batch_intents ORDER BY seq")).map((r) => String(r.batch_id));
      expect(batches).toEqual(left.map((s) => `b_${s}`));
      expect((await db.all("SELECT id FROM outbound_batches ORDER BY seq")).map((r) => String(r.id))).toEqual(batches);
      // The kept push_base still reads with its batch's tries.
      expect(await store.getBasePush(items[0]! as WorkItemId)).toMatchObject({ merge_sha: "sha2", attempts: 2, outcome: "pushed" });
      expect(await db.all("SELECT comment_id FROM outbound_deliveries")).toEqual([{ comment_id: "c1" }]);
      expect(await store.pruneDeliveredOutbox(30 * DAY, 100)).toEqual({ outbound_intents: 0, outbound_actions: 0, outbound_batch_intents: 0, outbound_batches: 0 });
    });

    it("pruneHistory deletes expired passports and revocations; no live passport loses its parent", async () => {
      const { store, clock } = await make();
      const db = dbOf(store);
      const passport = (id: string, parent: string | null, expires_in_ms: number) =>
        db.run(
          `INSERT INTO identity_passports (id, parent_id, principal, provider, origin, kind, restrictions, token_hash, key_id, issued_at, expires_at)
           VALUES (?, ?, 'service:worker', 'local', 'local', 'run', '{}', 'h', 'k', ?, ?)`,
          [id, parent, clock.now().toISOString(), new Date(clock.now().getTime() + expires_in_ms).toISOString()],
        );
      const revoke = (id: string, expires_in_ms: number) =>
        db.run("INSERT INTO identity_revocations (passport_id, revoked_by, reason, revoked_at, expires_at) VALUES (?, 'x', 'r', ?, ?)", [
          id, clock.now().toISOString(), new Date(clock.now().getTime() + expires_in_ms).toISOString(),
        ]);
      await passport("root", null, 1_000);
      await passport("mid", "root", 1_000);
      await passport("live", "mid", 10 * DAY);
      await passport("gone", null, 1_000);
      await passport("valid", null, 10 * DAY);
      await revoke("gone", 1_000);
      await revoke("valid", 10 * DAY);
      clock.advance(DAY);
      expect(await store.pruneHistory(90 * DAY, 100)).toMatchObject({ identity_passports: 1, identity_revocations: 1 });
      expect((await db.all("SELECT id FROM identity_passports ORDER BY id")).map((r) => r.id)).toEqual(["live", "mid", "root", "valid"]);
      expect(await db.all("SELECT passport_id FROM identity_revocations")).toEqual([{ passport_id: "valid" }]);
      // Once the child expires, its chain goes too.
      clock.advance(10 * DAY);
      await store.pruneHistory(90 * DAY, 100);
      await store.pruneHistory(90 * DAY, 100);
      expect(await db.all("SELECT id FROM identity_passports")).toEqual([]);
    });

    it("pruneHistory deletes claim pauses that ended before the cutoff; a live pause and a probe pause in effect stay, and a restarted pause reads", async () => {
      const { store, clock } = await make();
      const at = (ms: number) => new Date(clock.now().getTime() + ms).toISOString() as Timestamp;
      await store.pauseClaims(at(60_000));
      await store.pauseClaims(at(60_000), "model_stall");
      clock.advance(100 * DAY);
      await store.pauseClaims(at(DAY), "forge_auth");
      const names = async () => (await dbOf(store).all("SELECT name FROM worker_claim_pauses ORDER BY name")).map((r) => r.name);
      // The rate-limit pause ended long ago and goes; the stall is still in effect (no probe answered it), and the
      // live forge_auth pause stays.
      expect((await store.pruneHistory(90 * DAY, 100)).worker_claim_pauses).toBe(1);
      expect(await names()).toEqual(["forge_auth", "model_stall", "model_stall_since"]);
      expect(await store.getClaimPause("model_stall")).not.toBeNull();
      // Restarted, the pruned pause reads as any new one.
      expect(await store.pauseClaims(at(60_000))).toEqual({ extended: true, resume_at: at(60_000) });
      expect(await store.getClaimPause()).toBe(at(60_000));
    });
  });

  describe("recurring failure holds (design 05-alarms)", () => {
    it("a queued run of an item held with recurring_failure is not claimed; another item's is; released, it is", async () => {
      const { store, clock } = await make();
      const { item: held } = await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "held" } });
      const { item: other } = await store.createWorkItem(issue(2), system, { enqueue: { kind: "triage", idempotency_key: "other" } });
      const hold = await store.transition({ id: held.id, expected_version: held.version, actor: system, reason: "recurring_failure", patch: { blocked_on: "upstream", blocked_reason: "recurring_failure" } });
      expect(hold.ok).toBe(true);
      expect((await claimNext(store, clock, w1, ["triage"]))?.work_item_id).toBe(other.id);
      expect(await claimNext(store, clock, w1, ["triage"])).toBeNull();
      const now = (await store.getWorkItem(held.id))!;
      await store.transition({ id: held.id, expected_version: now.version, actor: system, reason: "released", patch: { blocked_on: "none", blocked_reason: null } });
      expect((await claimNext(store, clock, w2, ["triage"]))?.work_item_id).toBe(held.id);
    });
  });
  describe("restart history (design 05-restarts)", () => {
    const MIN = 60_000;
    const at = (clock: FakeClock, ago_ms: number) => new Date(clock.now().getTime() - ago_ms).toISOString();

    it("applying the same restart twice leaves one record; another reason at the same time is its own", async () => {
      const { store, clock } = await make();
      const r = { at: at(clock, 0), reason: "exit code 1" };
      expect(await store.recordChildRestart(r)).toEqual({ created: true });
      expect(await store.recordChildRestart({ ...r })).toEqual({ created: false });
      expect(await store.recordChildRestart({ at: r.at, reason: "boom" })).toEqual({ created: true });
      expect(await store.listChildRestartsWithin(30 * MIN)).toEqual(expect.arrayContaining([r, { at: r.at, reason: "boom" }]));
      expect((await store.listChildRestartsWithin(30 * MIN)).filter((x) => x.reason === r.reason)).toEqual([r]);
    });

    it("concurrent writes of one restart leave one record", async () => {
      const { store, clock } = await make();
      const r = { at: at(clock, 0), reason: "exit code 1" };
      const results = await Promise.all([store.recordChildRestart(r), store.recordChildRestart(r)]);
      expect(results.filter((x) => x.created)).toHaveLength(1);
      expect(await store.listChildRestartsWithin(30 * MIN)).toEqual([r]);
    });

    it("lists the restarts inside the window on the store's clock, oldest first", async () => {
      const { store, clock } = await make();
      const old = { at: at(clock, 31 * MIN), reason: "r1" };
      const mid = { at: at(clock, 10 * MIN), reason: "r2" };
      const last = { at: at(clock, 0), reason: "r3" };
      for (const r of [last, old, mid]) await store.recordChildRestart(r);
      expect(await store.listChildRestartsWithin(30 * MIN)).toEqual([mid, last]);
      expect(await store.listChildRestartsWithin(60 * MIN)).toEqual([old, mid, last]);
    });
  });
  describe("host sleeps (migration 28)", () => {
    const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString() as Timestamp;
    const sleep = (over: Partial<HostSleep> = {}): HostSleep => ({ worker_id: w1, woke_at: at(0), gap_ms: 120_000, run_id: null, ...over });

    it("stores a sleep with its ids, time and gap; recording it again keeps one row", async () => {
      const { store } = await make();
      expect(await store.listHostSleeps({ limit: 10 })).toEqual([]);
      expect(await store.recordHostSleep(sleep())).toEqual({ created: true, sleep: sleep() });
      // Same worker and wake time: the stored row, not a second one, even with another gap.
      expect(await store.recordHostSleep(sleep({ gap_ms: 1 }))).toEqual({ created: false, sleep: sleep() });
      expect(await store.listHostSleeps({ limit: 10 })).toEqual([sleep()]);
    });

    it("lists newest first, honours the limit, and keeps one row per worker for the same wake time", async () => {
      const { store } = await make();
      await store.recordHostSleep(sleep({ woke_at: at(1000) }));
      await store.recordHostSleep(sleep({ woke_at: at(3000) }));
      await store.recordHostSleep(sleep({ woke_at: at(2000) }));
      await store.recordHostSleep(sleep({ worker_id: w2, woke_at: at(3000) }));
      expect((await store.listHostSleeps({ limit: 10 })).map((h) => [h.worker_id, h.woke_at])).toEqual([
        [w2, at(3000)], [w1, at(3000)], [w1, at(2000)], [w1, at(1000)],
      ]);
      expect((await store.listHostSleeps({ limit: 2 })).map((h) => h.woke_at)).toEqual([at(3000), at(3000)]);
    });

    it("concurrent writes of one sleep leave one row", async () => {
      const { store } = await make();
      const results = await Promise.all([store.recordHostSleep(sleep()), store.recordHostSleep(sleep())]);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await store.listHostSleeps({ limit: 10 })).toEqual([sleep()]);
    });

    it("by work item: only sleeps recorded during that item's runs", async () => {
      const { store } = await make();
      const a = (await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } })).item;
      const b = (await store.createWorkItem(issue(2), system, { enqueue: { kind: "triage", idempotency_key: "t2" } })).item;
      const [ra] = await store.listRuns(a.id);
      const [rb] = await store.listRuns(b.id);
      await store.recordHostSleep(sleep({ woke_at: at(1000), run_id: ra!.id }));
      await store.recordHostSleep(sleep({ woke_at: at(2000), run_id: rb!.id }));
      await store.recordHostSleep(sleep({ woke_at: at(3000) }));
      await store.recordHostSleep(sleep({ woke_at: at(4000), run_id: ra!.id }));
      expect((await store.listHostSleeps({ limit: 10, work_item_id: a.id })).map((h) => [h.woke_at, h.run_id])).toEqual([
        [at(4000), ra!.id], [at(1000), ra!.id],
      ]);
      expect(await store.listHostSleeps({ limit: 10, work_item_id: "wi_none" as WorkItemId })).toEqual([]);
    });
  });
});
