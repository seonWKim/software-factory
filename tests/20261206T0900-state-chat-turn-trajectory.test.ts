import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261206T0900-state-chat-turn-trajectory.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// A stopped chat turn's trajectory (design 04-chat-agent): controller_chat_turns gains a nullable `trajectory`.
// Additive: a row stored before reads NULL (no backfill), and a rerun changes nothing.

const ID = "20261206T0900-state-chat-turn-trajectory";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
const OLD = "INSERT INTO controller_chat_turns (turn_id, session_id, status, reason, created_at, finished_at) VALUES ('ct_old', 'cs_old', 'failed', 'too_many_steps', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:01.000Z')";

describe(ID, () => {
  it("a fresh store has the column and the migration recorded", async () => {
    const { store } = await newStore();
    const cols = (await store.db.all("SELECT name FROM pragma_table_info('controller_chat_turns')")).map((r) => r.name);
    expect(cols).toContain("trajectory");
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: ["controller_chat_turns"] });
  });

  it("adds the column, keeps a row stored before with NULL (read as no trajectory), and a rerun changes nothing", async () => {
    const { store } = await newStore();
    const db = store.db;
    await db.run("ALTER TABLE controller_chat_turns DROP COLUMN trajectory");
    await db.run(OLD);
    const before = await db.all("SELECT * FROM controller_chat_turns");
    await migration.up(mdb(db));
    expect(await db.all("SELECT * FROM controller_chat_turns")).toEqual(before.map((r) => ({ ...r, trajectory: null })));
    await migration.up(mdb(db));
    expect(await db.all("SELECT * FROM controller_chat_turns")).toEqual(before.map((r) => ({ ...r, trajectory: null })));
    expect((await store.getChatTurn("ct_old"))?.trajectory).toBeNull();
  });
});
