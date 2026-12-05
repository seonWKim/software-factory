import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261205T1300-state-computer-agent-front.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// The front app of the computer run in progress: controller_computer_runs gains the nullable front_app column,
// additive with no backfill.

const ID = "20261205T1300-state-computer-agent-front";
const TABLE = "controller_computer_runs";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("adds the nullable front_app column and records the migration", async () => {
    const { store } = await newStore();
    const cols = await store.db.all(`SELECT name, "notnull" AS nn, type FROM pragma_table_info('${TABLE}')`);
    expect(cols).toEqual(expect.arrayContaining([{ name: "front_app", nn: 0, type: "TEXT" }]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
  });

  it("backfills nothing, and a rerun keeps the slot row", async () => {
    const { store } = await newStore();
    await store.claimComputerRun({ run_id: "cr_1", lease_ms: 60_000 });
    expect(await store.db.all(`SELECT front_app FROM ${TABLE}`)).toEqual([{ front_app: null }]);
    await store.db.run(`UPDATE ${TABLE} SET front_app = 'Google Chrome'`);
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });
});
