import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261218T1000-state-browser-page-reads.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Page reads: controller_browser_page_reads and its index, additive, no backfill.

const ID = "20261218T1000-state-browser-page-reads";
const TABLE = "controller_browser_page_reads";
const INDEX = "controller_browser_page_reads_status";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("creates the table and its index and records the migration", async () => {
    const { store } = await newStore();
    expect(await store.db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [TABLE])).toEqual([{ name: TABLE }]);
    expect(await store.db.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`, [INDEX])).toEqual([{ name: INDEX }]);
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
  });

  it("adds no row, and a rerun keeps the rows", async () => {
    const { store } = await newStore();
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual([]);
    await store.enqueuePageRead("r1", "https://example.com/");
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });

  it("is in schema/sqlite/controller.sql", () => {
    const sql = readFileSync("schema/sqlite/controller.sql", "utf8");
    expect(sql).toContain(`CREATE TABLE ${TABLE} (`);
    expect(sql).toContain(`CREATE INDEX ${INDEX} ON ${TABLE}`);
  });
});
