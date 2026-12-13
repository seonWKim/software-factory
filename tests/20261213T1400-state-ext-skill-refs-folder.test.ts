import { describe, expect, it } from "vitest";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import migration from "../src/state/migrations/20261213T1400-state-ext-skill-refs-folder.migration.js";
import type { MigrationDb } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Skill folder version: ext_skill_refs gains the nullable folder_sha256 column, additive, no backfill.

describe("20261213T1400-state-ext-skill-refs-folder", () => {
  it("adds the nullable column to a store without it, keeps its rows with no value, and a rerun changes nothing", async () => {
    const db = storeSql((await newStore()).store);
    await db.run("ALTER TABLE ext_skill_refs DROP COLUMN folder_sha256");
    await db.run("INSERT INTO ext_skill_refs (id, source, kind, name, path, sha256, added_by, created_at, updated_at) VALUES ('sr_1', 'claude', 'skill', 'x', '/x/SKILL.md', 'h', 'me', 't0', 't0')");
    const mdb: MigrationDb = { dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) };
    await migration.up(mdb);
    await migration.up(mdb);
    expect(await db.all(`SELECT "notnull" AS nn, type FROM pragma_table_info('ext_skill_refs') WHERE name = 'folder_sha256'`)).toEqual([{ nn: 0, type: "TEXT" }]);
    expect(await db.all("SELECT id, sha256, folder_sha256 FROM ext_skill_refs")).toEqual([{ id: "sr_1", sha256: "h", folder_sha256: null }]);
    expect(migration).toMatchObject({ change: "additive", tables: [] });
  });
});
