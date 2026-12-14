import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261205T1001-state-automation-pending-runs.migration.js";
import { MIGRATIONS_TABLE } from "../src/state/index.js";
import { TABLE_DOCS } from "../src/state/table-docs.js";
import { ID, STEPS, TABLE, mdb } from "./helpers/automation-pending-runs.js";
import { newStore } from "./helpers/store.js";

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
