import { describe, expect, it } from "vitest";
import migration from "../src/state/migrations/20261210T1000-state-suggestions-became.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// controller_suggestions is rebuilt with the kinds skill, plugin and rule and the state became; rows are carried as they were.

const ID = "20261210T1000-state-suggestions-became";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("is recorded, takes the new kinds and state, and keeps the created_at index", async () => {
    const { store } = await newStore();
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    for (const kind of ["automate", "feedback", "link", "skill", "plugin", "rule"] as const) {
      const s = await store.insertSuggestion({ kind, title: kind, body: "b", evidence: "e", proposed_action: "{}" });
      expect(s.kind).toBe(kind);
    }
    expect(await store.db.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'controller_suggestions_created_at' AND tbl_name = 'controller_suggestions'")).toHaveLength(1);
    await expect(store.db.run("INSERT INTO controller_suggestions (id, kind, title, body, evidence, proposed_action, created_at) VALUES ('x', 'other', 't', 'b', 'e', 'p', 'now')")).rejects.toThrow();
  });

  it("moves a new suggestion to became once", async () => {
    const { store } = await newStore();
    const s = await store.insertSuggestion({ kind: "rule", title: "t", body: "b", evidence: "e", proposed_action: "{}" });
    expect(await store.becameSuggestion({ id: s.id, reason: null, by: "local:o" as never })).toMatchObject({ answered: true, suggestion: { state: "became" } });
    expect(await store.becameSuggestion({ id: s.id, reason: null, by: "local:o" as never })).toMatchObject({ answered: false, suggestion: { state: "became" } });
    expect(await store.answerSuggestion({ id: s.id, answer: "dismiss", reason: null, by: "local:o" as never })).toMatchObject({ answered: false, suggestion: { state: "became" } });
  });

  it("carries every old row with its kind and state, and a rerun changes nothing", async () => {
    const { store } = await newStore();
    const old = await store.insertSuggestion({ kind: "automate", title: "t", body: "b", evidence: "e", proposed_action: "p" });
    await store.answerSuggestion({ id: old.id, answer: "accept", reason: "r", by: "local:o" as never });
    const before = await store.db.all("SELECT * FROM controller_suggestions");
    await migration.up(mdb(store.db));
    expect(await store.db.all("SELECT * FROM controller_suggestions")).toEqual(before);
    expect(before).toEqual([expect.objectContaining({ kind: "automate", state: "accepted", answer_reason: "r" })]);
    expect(await migration.verify?.(mdb(store.db))).toEqual([]);
  });
});
