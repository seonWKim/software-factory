import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261205T1002-state-automation-pending-run-steps.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Pending run steps and typed values: controller_automation_pending_runs gains the nullable typed_values and
// step_results columns, additive with no backfill.

const ID = "20261205T1002-state-automation-pending-run-steps";
const TABLE = "controller_automation_pending_runs";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("adds the two nullable columns and records the migration", async () => {
    const { store } = await newStore();
    const cols = await store.db.all(`SELECT name, "notnull" AS nn, type FROM pragma_table_info('${TABLE}')`);
    expect(cols).toEqual(expect.arrayContaining([{ name: "typed_values", nn: 0, type: "TEXT" }, { name: "step_results", nn: 0, type: "TEXT" }]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
  });

  it("backfills nothing, and a rerun keeps every queued run", async () => {
    const { store } = await newStore();
    await store.enqueuePendingRun({ held_id: "hw_1", steps: [] });
    expect(await store.db.all(`SELECT typed_values, step_results FROM ${TABLE}`)).toEqual([{ typed_values: null, step_results: null }]);
    await store.db.run(`UPDATE ${TABLE} SET typed_values = '{"1":"x"}', step_results = '[]'`);
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });
});
