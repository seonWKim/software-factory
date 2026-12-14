import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261212T1100-state-test-slot-full-suite.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// worker_test_slots gains full_suite, additive, default 0, no backfill.

const ID = "20261212T1100-state-test-slot-full-suite";
const TABLE = "worker_test_slots";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("adds full_suite with default 0: a row stored before it reads 0, and a rerun changes nothing", async () => {
    const { store } = await newStore();
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    await store.db.run(`ALTER TABLE ${TABLE} DROP COLUMN full_suite`);
    await store.db.run(`INSERT INTO ${TABLE} (holder, expires_at) VALUES ('run_1', '2026-12-12T10:00:00.000Z')`);
    for (let i = 0; i < 2; i++) {
      await migration.up(mdb(store.db));
      expect(await store.db.all(`SELECT holder, full_suite FROM ${TABLE}`)).toEqual([{ holder: "run_1", full_suite: 0 }]);
    }
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
  });
});
