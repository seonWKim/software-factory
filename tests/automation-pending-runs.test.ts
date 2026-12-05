import { describe, expect, it } from "vitest";
import type { UserId } from "../src/shared/types.js";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { REGISTRY } from "../src/api/index.js";
import { callWrite, registryWrites } from "../src/api/registry.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { AutomationStep } from "../src/interfaces/step-browser.js";
import migration from "../src/state/migrations/20261205T1001-state-automation-pending-runs.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { TABLE_DOCS } from "../src/state/table-docs.js";
import { PENDING_RUN_PATH, isSourcePath } from "../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// Pending automation runs (phase 1 of 2 of local-task-tk_a3f9780f): one controller_automation_pending_runs row per
// confirmed run; a claim takes the oldest pending run with one conditional update, a finish ends a claimed run once,
// and the pending-run path is a source path guarded by the localhost Host and the pairing token.

const ID = "20261205T1001-state-automation-pending-runs";
const TABLE = "controller_automation_pending_runs";
const OWNER = "local:owner" as UserId;
const STEPS: AutomationStep[] = [{ action: "click", role: "button", name: "Deploy", url: "https://ci.example.com/build" }];
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

async function setup() {
  const { store, clock } = await newStore(new FakeClock("2026-12-05T10:00:00.000Z"));
  const d = { store, scanner: cleanScanner, clock, activity: { source: "browser", skip_hosts: [], allow_hosts: [] } } as unknown as ServerDeps;
  return { store, clock, d };
}

const poll = (d: ServerDeps, body: unknown, host = "127.0.0.1:4310") =>
  respond(d, { method: "POST", url: PENDING_RUN_PATH, host, contentType: "application/json", body: JSON.stringify(body) });

async function pair(d: ServerDeps): Promise<string> {
  const r = await callWrite(REGISTRY, d, "day.pair", {}, OWNER);
  expect(r.status).toBe(200);
  return (r.value as { token: string }).token;
}

describe(ID, () => {
  it("creates the table with a status, a reason and a claim time column, and records the migration", async () => {
    const { store } = await newStore();
    const cols = (await store.db.all(`SELECT name FROM pragma_table_info('${TABLE}')`)).map((r) => r.name);
    expect(cols).toEqual(expect.arrayContaining(["id", "held_id", "steps", "status", "reason", "created_at", "claimed_at", "claimed_by", "finished_at"]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
    await expect(store.db.run(`INSERT INTO ${TABLE} (id, held_id, steps, status, created_at) VALUES ('x', 'h', '[]', 'running', 't')`)).rejects.toThrow();
    expect(TABLE_DOCS[TABLE]).toMatch(/^\S[^\n]*\.$/);
  });

  it("is additive: a rerun keeps every queued run", async () => {
    const { store } = await newStore();
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });
});

describe("pending automation runs in the store", () => {
  it("queues one pending run per held write", async () => {
    const { store } = await setup();
    const first = await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect(first).toMatchObject({ created: true, run: { held_id: "hw_1", steps: STEPS, status: "pending", reason: null, claimed_at: null, created_at: "2026-12-05T10:00:00.000Z" } });
    const again = await store.enqueuePendingRun({ held_id: "hw_1", steps: [] });
    expect(again).toEqual({ created: false, run: first.run });
  });

  it("claims the oldest pending run with one conditional update, so two workers cannot claim the same run", async () => {
    const { store, clock } = await setup();
    const a = (await store.enqueuePendingRun({ held_id: "hw_a", steps: STEPS })).run;
    clock.advance(1000);
    const b = (await store.enqueuePendingRun({ held_id: "hw_b", steps: STEPS })).run;
    clock.advance(1000);

    const [one, two, three] = await Promise.all([store.claimPendingRun("browser"), store.claimPendingRun("other"), store.claimPendingRun("third")]);
    const claimed = [one, two, three].filter((r) => r !== null);
    expect(claimed.map((r) => r!.id).sort()).toEqual([a.id, b.id].sort());
    expect(new Set(claimed.map((r) => r!.id)).size).toBe(claimed.length);
    expect([one, two, three]).toContain(null);
    for (const r of claimed) expect(r).toMatchObject({ status: "claimed", claimed_at: "2026-12-05T10:00:02.000Z" });
    expect(await store.claimPendingRun("browser")).toBeNull();
  });

  it("claims in queue order", async () => {
    const { store, clock } = await setup();
    const a = (await store.enqueuePendingRun({ held_id: "hw_a", steps: STEPS })).run;
    clock.advance(1000);
    const b = (await store.enqueuePendingRun({ held_id: "hw_b", steps: STEPS })).run;
    expect((await store.claimPendingRun("browser"))?.id).toBe(a.id);
    expect((await store.claimPendingRun("browser"))).toMatchObject({ id: b.id, claimed_by: "browser" });
  });

  it("claims only a run queued within the last 30 seconds; an older pending run finishes failed in the same claim", async () => {
    const { store, clock } = await setup();
    const old = (await store.enqueuePendingRun({ held_id: "hw_old", steps: STEPS })).run;
    await store.db.run(`UPDATE ${TABLE} SET typed_values = '{"1":"x"}' WHERE id = ?`, [old.id]);
    clock.advance(20_000);
    const edge = (await store.enqueuePendingRun({ held_id: "hw_edge", steps: STEPS })).run;
    clock.advance(10_001);
    expect(await store.claimPendingRun("browser")).toMatchObject({ id: edge.id, status: "claimed" });
    const [row] = await store.db.all(`SELECT status, reason, finished_at, claimed_by, typed_values FROM ${TABLE} WHERE id = ?`, [old.id]);
    expect(row).toEqual({ status: "failed", reason: "no extension claimed this run within 30 seconds", finished_at: "2026-12-05T10:00:30.001Z", claimed_by: null, typed_values: null });
    expect(await store.claimPendingRun("browser")).toBeNull();
  });

  it("claims a run queued exactly 30 seconds ago", async () => {
    const { store, clock } = await setup();
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    clock.advance(30_000);
    expect((await store.claimPendingRun("browser"))?.id).toBe(run.id);
  });

  it("finishes a claimed run once: a second finish of the same run is refused", async () => {
    const { store, clock } = await setup();
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    expect(await store.finishPendingRun({ id: run.id, status: "done", reason: "ran" })).toBe(false);
    await store.claimPendingRun("browser");
    clock.advance(5000);
    expect(await store.finishPendingRun({ id: run.id, status: "failed", reason: "step 1: no such button" })).toBe(true);
    expect(await store.finishPendingRun({ id: run.id, status: "done", reason: "ran" })).toBe(false);
    expect(await store.finishPendingRun({ id: "apr_unknown", status: "done", reason: "ran" })).toBe(false);
    const [row] = await store.db.all(`SELECT status, reason, finished_at FROM ${TABLE} WHERE id = ?`, [run.id]);
    expect(row).toEqual({ status: "failed", reason: "step 1: no such button", finished_at: "2026-12-05T10:00:05.000Z" });
  });
});

describe("the pending-run endpoint guard", () => {
  it("is a source path, matched exactly, and the declared capability activity.pending-run with permission source", () => {
    expect(isSourcePath(PENDING_RUN_PATH)).toBe(true);
    expect(isSourcePath(`${PENDING_RUN_PATH}/x`)).toBe(false);
    expect(ACTIVITY.find((c) => c.id === "activity.pending-run")).toMatchObject({ method: "POST", permission: "source", path: PENDING_RUN_PATH, area: "activity" });
    expect(registryWrites(REGISTRY, PENDING_RUN_PATH)).toBe(true);
  });

  it("answers 404 while plugins.activity_source is left out, and claims nothing", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect((await poll({ ...d, activity: undefined } as unknown as ServerDeps, { token })).status).toBe(404);
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });

  it("claims the next pending run for the token's source, with no Origin or CSRF token", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    const r = await poll(d, { token });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ run: { id: run.id, steps: STEPS, status: "claimed", claimed_by: "browser" } });
    expect(JSON.parse((await poll(d, { token })).body)).toEqual({ run: null });
  });

  it("refuses a request without a localhost Host header and claims nothing", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    for (const host of ["evil.example.com", "127.0.0.1.evil.com:4310", undefined]) {
      const r = await respond(d, { method: "POST", url: PENDING_RUN_PATH, host, contentType: "application/json", body: JSON.stringify({ token }) });
      expect(r.status).toBe(403);
    }
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });

  it("refuses a request without the pairing token, with an unknown one, or from a source turned off", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect((await poll(d, {})).status).toBe(401);
    expect((await poll(d, { token: "" })).status).toBe(401);
    expect((await poll(d, { token: "not-a-token" })).status).toBe(401);
    await store.setActivitySourceEnabled("browser", false);
    expect((await poll(d, { token })).status).toBe(403);
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });
});
