import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261204T1800-state-activity-kind-duration.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Activity event kind and duration (design 08-activity, phase 2 of 2 of local-task-tk_08b00657):
// controller_activity_events gains the nullable kind and duration_ms columns.

const ID = "20261204T1800-state-activity-kind-duration";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
const AT = "2026-12-04T09:00:00.000Z" as never;

describe(ID, () => {
  it("adds the two nullable columns and records the migration", async () => {
    const { store } = await newStore();
    const cols = await store.db.all("SELECT name, \"notnull\" AS nn FROM pragma_table_info('controller_activity_events')");
    expect(cols).toEqual(expect.arrayContaining([{ name: "kind", nn: 0 }, { name: "duration_ms", nn: 0 }]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive" });
  });

  it("stores an event without them as null and reads it back without them", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([{ source: "chrome", host: "a.com", url: "", title: "", at: AT }]);
    expect(await store.db.all("SELECT kind, duration_ms FROM controller_activity_events")).toEqual([{ kind: null, duration_ms: null }]);
    const [e] = await store.listActivityEvents(1);
    expect(e).not.toHaveProperty("kind");
    expect(e).not.toHaveProperty("duration_ms");
  });

  it("is additive: a rerun keeps every stored event with its kind and duration", async () => {
    const { store } = await newStore();
    await store.addActivityEvents([{ source: "chrome", host: "a.com", url: "", title: "", at: AT, kind: "close", duration_ms: 42 }]);
    const before = await store.db.all("SELECT * FROM controller_activity_events");
    await migration.up(mdb(store.db));
    expect(await store.db.all("SELECT * FROM controller_activity_events")).toEqual(before);
    expect(await store.listActivityEvents(1)).toEqual([expect.objectContaining({ kind: "close", duration_ms: 42 })]);
  });
});
