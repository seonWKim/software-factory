import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261129T0900-state-chat-turn-phase.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// A chat turn's phase (design 04-chat-agent): controller_chat_turns gains a nullable `phase`, one of writing, reading
// or adding_task. Additive: a row stored before reads NULL (no backfill), and a rerun changes nothing.

const ID = "20261129T0900-state-chat-turn-phase";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
const OLD = "INSERT INTO controller_chat_turns (turn_id, session_id, status, reason, created_at, finished_at) VALUES ('ct_old', 'cs_old', 'running', NULL, '2026-11-28T00:00:00.000Z', NULL)";

describe(ID, () => {
  it("a fresh store has the column and the migration recorded", async () => {
    const { store } = await newStore();
    const cols = (await store.db.all("SELECT name FROM pragma_table_info('controller_chat_turns')")).map((r) => r.name);
    expect(cols).toContain("phase");
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: ["controller_chat_turns"] });
  });

  it("adds the column, keeps a row stored before with NULL, refuses any other phase, and a rerun changes nothing", async () => {
    const { store } = await newStore();
    const db = store.db;
    await db.run("ALTER TABLE controller_chat_turns DROP COLUMN phase");
    await db.run(OLD);
    const before = await db.all("SELECT * FROM controller_chat_turns");
    await migration.up(mdb(db));
    expect(await db.all("SELECT * FROM controller_chat_turns")).toEqual(before.map((r) => ({ ...r, phase: null })));
    await migration.up(mdb(db));
    expect(await db.all("SELECT * FROM controller_chat_turns")).toEqual(before.map((r) => ({ ...r, phase: null })));
    await expect(db.run("UPDATE controller_chat_turns SET phase = 'call_feature' WHERE turn_id = 'ct_old'")).rejects.toThrow(/CHECK/i);
  });
});
