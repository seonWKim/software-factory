import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261212T1000-state-automation-pending-run-screenshot.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Pending run screenshot: controller_automation_pending_runs gains the nullable screenshot column, additive, no backfill.

const ID = "20261212T1000-state-automation-pending-run-screenshot";
const TABLE = "controller_automation_pending_runs";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("adds the nullable screenshot column and records the migration", async () => {
    const { store } = await newStore();
    const cols = await store.db.all(`SELECT name, "notnull" AS nn, type FROM pragma_table_info('${TABLE}')`);
    expect(cols).toEqual(expect.arrayContaining([{ name: "screenshot", nn: 0, type: "TEXT" }]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
  });

  it("backfills nothing, and a rerun keeps every queued run", async () => {
    const { store } = await newStore();
    await store.enqueuePendingRun({ held_id: "hw_1", steps: [] });
    expect(await store.db.all(`SELECT screenshot FROM ${TABLE}`)).toEqual([{ screenshot: null }]);
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });
});
