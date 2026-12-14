import { describe, expect, it } from "vitest";
import type { TestSlotRound, TestSlotUse } from "../src/interfaces/factory-store.js";
import type { CheckRound } from "../src/shared/checks.js";
import type { ExecResult } from "../src/shared/sandbox.js";
import type { RunId } from "../src/shared/types.js";
import migration from "../src/state/migrations/20261211T1300-state-test-slot-holds.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { recordTestSlotWait } from "../src/impl/store/sql/test-slots.js";
import { TEST_SLOT_POLL_MS, TestSlot } from "../src/worker/test-slot.js";
import { newStore } from "./helpers/store.js";

// Test slot holds beside waits (design 04-pre-push-gates): each ended wait and each ended grant (released, or lost at a
// renewal) is one append-only worker_test_slot_waits row with what, run, attempt, kind, round, ms, start, end and cap,
// keyed on (run, attempt, what, round, start) so a repeated write adds nothing.

const ID = "20261211T1300-state-test-slot-holds";
const TEST = ["npm", "test"];
const LEASE = 60_000;
const DAY = 24 * 60 * 60_000;
const id = (n: string) => `run_${n}` as RunId;
const ok = (): ExecResult => ({ exit_code: 0, signal: null, stdout: "", stderr: "", timed_out: false });
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

async function fixture(cap = 1) {
  const { store, clock } = await newStore();
  const recorded: TestSlotUse[] = [];
  const slot = (holder: RunId, kind = "implement", attempt = 2) => new TestSlot({
    store, clock, test_command: TEST, cap: () => cap, lease_ms: () => LEASE,
    recordWait: (h, lease_ms) => recordTestSlotWait(store, clock.now(), { holder: h, lease_ms }),
    use: { attempt, kind, record: (u) => (recorded.push(u), store.recordTestSlotUse(u)) },
    warn: () => {},
  }, holder, kind === "merge-check");
  /** A check run whose full test command takes `ms` on the clock, or waits for `gate`. */
  const checks = (ms: number, gate?: Promise<void>) => async (commands: readonly (readonly string[])[], _signal: AbortSignal): Promise<CheckRound> => {
    if (gate) await gate;
    clock.advance(ms);
    return { results: commands.map((c) => ({ command: [...c], ok: true, how: "passed", tail: "" })), failed: null };
  };
  const all = () => store.listTestSlotUse("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z");
  return { store, clock, slot, checks, recorded, all };
}

describe("test slot holds and waits", () => {
  it("a full-suite check that takes and releases a slot writes one hold row with its round and held ms", async () => {
    const f = await fixture();
    const start = f.clock.now().toISOString();
    const round = await f.slot(id("a")).runChecks([TEST], new AbortController().signal, f.checks(3000));
    expect(round.failed).toBeNull();
    expect(await f.all()).toEqual([{
      seq: expect.any(Number), what: "hold", run_id: id("a"), attempt: 2, kind: "implement", round: "pre_push", ms: 3000,
      started_at: start, ended_at: f.clock.now().toISOString(), cap: 1,
    }]);
  });

  it("records the round the check names: the Stop check, the pre-push checks and the merge check", async () => {
    const f = await fixture();
    const a = f.slot(id("a"));
    await a.forRound("stop").runChecks([TEST], new AbortController().signal, f.checks(10));
    await a.runChecks([TEST], new AbortController().signal, f.checks(10));
    await f.slot(id("m"), "merge-check").runChecks([TEST], new AbortController().signal, f.checks(10));
    const rounds = (await f.all()).map((u) => [u.run_id, u.what, u.round, u.kind] as const);
    expect(rounds).toContainEqual([id("a"), "hold", "stop", "implement"]);
    expect(rounds).toContainEqual([id("a"), "hold", "pre_push", "implement"]);
    expect(rounds).toContainEqual([id("m"), "hold", "merge_check", "merge-check"]);
  });

  it("a wait writes one wait row, with the same round and cap", async () => {
    const f = await fixture();
    let open!: () => void;
    const first = f.slot(id("a")).runChecks([TEST], new AbortController().signal, f.checks(0, new Promise<void>((r) => (open = r))));
    await settle();
    const waitStart = f.clock.now().toISOString();
    const second = f.slot(id("b")).runChecks([TEST], new AbortController().signal, f.checks(500));
    await settle();
    f.clock.advance(4000);
    await settle();
    open();
    await first;
    await second;
    const waits = (await f.all()).filter((u) => u.what === "wait");
    expect(waits).toEqual([expect.objectContaining({ what: "wait", run_id: id("b"), attempt: 2, kind: "implement", round: "pre_push", cap: 1, started_at: waitStart })]);
    expect(waits[0]!.ms).toBeGreaterThanOrEqual(4000);
    expect((await f.all()).filter((u) => u.what === "hold").map((u) => u.run_id).sort()).toEqual([id("a"), id("b")]);
  });

  it("a release after the lease is lost writes one hold row for the lost grant", async () => {
    const f = await fixture();
    const slot = f.slot(id("a"));
    const ctl = new AbortController();
    const done = slot.runChecks([TEST], ctl.signal, async () => {
      f.clock.advance(1000);
      await f.store.db.run("DELETE FROM worker_test_slots WHERE holder = ?", [id("a")]);
      await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
      await slot.renew(); // the grant ends here, lost
      return { results: [], failed: null };
    });
    await settle();
    expect(slot.waiting()).toBe(true);
    ctl.abort(new Error("stopped"));
    await expect(done).rejects.toThrow("stopped");
    const rows = await f.all();
    expect(rows.filter((u) => u.what === "hold")).toEqual([expect.objectContaining({ run_id: id("a"), ms: 1000 })]);
    expect(rows.filter((u) => u.what === "wait")).toEqual([expect.objectContaining({ run_id: id("a") })]);
    expect(f.recorded.filter((u) => u.what === "hold")).toHaveLength(1);
  });

  it("a lost grant and its regrant are two rows, each written once", async () => {
    const f = await fixture();
    const slot = f.slot(id("a"));
    let calls = 0;
    const done = slot.runChecks([TEST], new AbortController().signal, async (commands) => {
      if (++calls > 1) return { results: commands.map((c) => ({ command: [...c], ok: true, how: "passed", tail: "" })), failed: null };
      await f.store.db.run("DELETE FROM worker_test_slots WHERE holder = ?", [id("a")]);
      await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
      await slot.renew();
      return { results: [], failed: null };
    });
    await settle();
    await f.store.releaseTestSlot(id("other"), f.clock.now().toISOString());
    f.clock.advance(TEST_SLOT_POLL_MS);
    expect((await done).failed).toBeNull();
    const holds = (await f.all()).filter((u) => u.what === "hold");
    expect(holds).toHaveLength(2);
    expect(new Set(holds.map((u) => u.started_at)).size).toBe(2);
  });

  it("releasing twice writes one row: the second release has no grant to end, and a repeated write is ignored", async () => {
    const f = await fixture();
    const slot = f.slot(id("a"));
    await slot.runChecks([TEST], new AbortController().signal, f.checks(5));
    await slot.renew(); // idle: nothing held, nothing written
    await f.store.releaseTestSlot(id("a"), f.clock.now().toISOString());
    expect(await f.all()).toHaveLength(1);
    expect(await f.store.recordTestSlotUse(f.recorded[0]!)).toBe(false);
    expect(await f.all()).toHaveLength(1);
  });
});

describe("the stored rows", () => {
  const use = (o: Partial<TestSlotUse> = {}): TestSlotUse => ({
    what: "hold", run_id: id("a"), attempt: 1, kind: "implement", round: "pre_push" as TestSlotRound, ms: 10,
    started_at: "2026-12-10T00:00:00.000Z", ended_at: "2026-12-10T00:00:00.010Z", cap: 2, ...o,
  });

  it("are keyed on run, attempt, what, round and start: a repeated write adds nothing, another key adds a row", async () => {
    const { store } = await newStore();
    expect(await store.recordTestSlotUse(use())).toBe(true);
    expect(await store.recordTestSlotUse(use({ ms: 99, ended_at: "2026-12-10T01:00:00.000Z" }))).toBe(false);
    for (const o of [{ attempt: 2 }, { what: "wait" as const }, { round: "stop" as const }, { started_at: "2026-12-10T00:00:01.000Z" }, { run_id: id("b") }]) {
      expect(await store.recordTestSlotUse(use(o))).toBe(true);
    }
    const rows = await store.listTestSlotUse("2026-12-09T00:00:00.000Z", "2026-12-11T00:00:00.000Z");
    expect(rows.filter((r) => r.run_id === id("a") && r.attempt === 1 && r.what === "hold" && r.round === "pre_push" && r.started_at === use().started_at)).toEqual([
      { ...use(), seq: expect.any(Number) },
    ]);
  });

  it("are listed over a time range (from, to), newest first; the Efficiency ranges read it", async () => {
    const { store } = await newStore();
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    const ages = { h1: 60 * 60_000, d3: 3 * DAY, d20: 20 * DAY, d60: 60 * DAY, d100: 100 * DAY };
    for (const [name, ago] of Object.entries(ages)) await store.recordTestSlotUse(use({ run_id: id(name), started_at: at(ago + 10), ended_at: at(ago) }));
    const range = async (ms: number) => (await store.listTestSlotUse(at(ms), at(0))).map((r) => r.run_id);
    expect(await range(DAY)).toEqual([id("h1")]);
    expect(await range(7 * DAY)).toEqual([id("h1"), id("d3")]);
    expect(await range(30 * DAY)).toEqual([id("h1"), id("d3"), id("d20")]);
    expect(await range(90 * DAY)).toEqual([id("h1"), id("d3"), id("d20"), id("d60")]);
    expect((await store.listTestSlotUse(at(ages.d60), at(ages.d3))).map((r) => r.run_id)).toEqual([id("d3"), id("d20"), id("d60")]);
  });
});

describe(ID, () => {
  it("is recorded and adds the columns and the key to the wait table, keeping an older wait with no backfill", async () => {
    const { store } = await newStore();
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    // The table as the wait migration left it, with one wait stored then.
    await store.db.run("DROP INDEX worker_test_slot_waits_once");
    await store.db.run("DROP INDEX worker_test_slot_waits_ended");
    for (const c of ["what", "attempt", "round", "cap", "started_at"]) await store.db.run(`ALTER TABLE worker_test_slot_waits DROP COLUMN ${c}`);
    await store.db.run("INSERT INTO worker_test_slot_waits (run_id, kind, waited_ms, ended_at) VALUES (?, 'merge-check', 7, '2026-12-11T09:00:00.000Z')", [id("old")]);
    await migration.up(mdb(store.db));
    const after = await store.db.all("SELECT * FROM worker_test_slot_waits");
    await migration.up(mdb(store.db)); // a rerun changes nothing
    expect(await store.db.all("SELECT * FROM worker_test_slot_waits")).toEqual(after);
    expect(after).toEqual([{ seq: expect.any(Number), run_id: id("old"), kind: "merge-check", waited_ms: 7, ended_at: "2026-12-11T09:00:00.000Z", what: "wait", attempt: null, round: null, cap: null, started_at: null }]);
    expect(await store.db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'worker_test_slot_waits_once'")).toHaveLength(1);
    expect(await store.listTestSlotUse("2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z")).toEqual([
      { seq: expect.any(Number), what: "wait", run_id: id("old"), attempt: null, kind: "merge-check", round: null, ms: 7, started_at: null, ended_at: "2026-12-11T09:00:00.000Z", cap: null },
    ]);
  });
});
