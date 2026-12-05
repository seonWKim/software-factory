import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { NewSuggestion } from "../src/interfaces/factory-store.js";
import migration from "../src/state/migrations/20261204T1200-state-controller-suggestions.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Suggestions (phase 1 of 3 of local-task-tk_022dfa9e): one controller_suggestions row per suggestion the factory makes
// its owner, with a CHECK on kind and state. Additive: a new table, no backfill. The store lists them newest first, and
// the owner's answer is one conditional update that applies only while the suggestion is new.

const ID = "20261204T1200-state-controller-suggestions";
const TABLE = "controller_suggestions";
const OWNER = "local:owner@example.com" as UserId;
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });
const sample = (n: number, kind: NewSuggestion["kind"] = "automate"): NewSuggestion =>
  ({ kind, title: `Suggestion ${n}`, body: `pattern ${n}`, evidence: `ev_${n}`, proposed_action: `do ${n}` });
const insertRaw = (kind: string, state: string) =>
  `INSERT INTO ${TABLE} (id, kind, title, body, evidence, proposed_action, created_at, state) VALUES ('sg_raw_${kind}_${state}', '${kind}', 't', 'b', 'e', 'p', '2026-12-04T09:00:00.000Z', '${state}')`;

describe(ID, () => {
  it("creates controller_suggestions with its columns, records the migration as additive, and writes no rows", async () => {
    const { store } = await newStore();
    const cols = (await store.db.all(`SELECT name FROM pragma_table_info('${TABLE}')`)).map((r) => r.name);
    const want = ["id", "kind", "title", "body", "evidence", "proposed_action", "created_at", "state", "answer_reason", "answered_at", "answered_by"];
    expect(cols).toEqual(expect.arrayContaining(want));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive", tables: [TABLE] });
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual([]);
    expect(await store.listSuggestions(100)).toEqual([]);
  });

  it("accepts only automate, feedback or link as kind, and only new, accepted or dismissed as state", async () => {
    const { store } = await newStore();
    for (const kind of ["automate", "feedback", "link"]) await store.db.run(insertRaw(kind, "new"));
    for (const state of ["accepted", "dismissed"]) await store.db.run(insertRaw("link", state));
    await expect(store.db.run(insertRaw("other", "new"))).rejects.toThrow(/CHECK/i);
    await expect(store.db.run(insertRaw("automate", "snoozed"))).rejects.toThrow(/CHECK/i);
    await expect(store.db.run(`UPDATE ${TABLE} SET state = 'pending' WHERE id = 'sg_raw_link_new'`)).rejects.toThrow(/CHECK/i);
  });

  it("is safe to run twice: a rerun on a store with suggestions keeps every row and writes none", async () => {
    const { store } = await newStore();
    await store.insertSuggestion(sample(1));
    const before = await store.db.all(`SELECT * FROM ${TABLE}`);
    await migration.up(mdb(store.db));
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual(before);
  });

  it("creates the table on a store without it, with no backfill", async () => {
    const { store } = await newStore();
    await store.db.run(`DROP TABLE ${TABLE}`);
    await migration.up(mdb(store.db));
    expect(await store.db.all(`SELECT * FROM ${TABLE}`)).toEqual([]);
  });
});

describe("suggestions in the store", () => {
  it("inserts a suggestion as new at the store's time and lists suggestions newest first", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T09:00:00.000Z"));
    const first = await store.insertSuggestion(sample(1, "feedback"));
    expect(first).toEqual({
      id: expect.stringMatching(/^sg_/), kind: "feedback", title: "Suggestion 1", body: "pattern 1", evidence: "ev_1", proposed_action: "do 1",
      created_at: "2026-12-04T09:00:00.000Z", state: "new", answer_reason: null, answered_at: null, answered_by: null,
    });
    clock.advance(1000);
    const second = await store.insertSuggestion(sample(2, "link"));
    clock.advance(1000);
    const third = await store.insertSuggestion(sample(3));
    const listed = await store.listSuggestions(100);
    expect(listed.map((s) => s.id)).toEqual([third.id, second.id, first.id]);
    expect(listed[2]).toEqual(first);
    expect((await store.listSuggestions(2)).map((s) => s.id)).toEqual([third.id, second.id]);
  });

  it("accept sets accepted, dismiss sets dismissed, each with its reason, time and the answering user", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T09:00:00.000Z"));
    const a = await store.insertSuggestion(sample(1));
    const b = await store.insertSuggestion(sample(2));
    clock.advance(60_000);
    expect(await store.answerSuggestion({ id: a.id, answer: "accept", reason: "useful", by: OWNER })).toEqual({
      answered: true, suggestion: { ...a, state: "accepted", answer_reason: "useful", answered_at: "2026-12-04T09:01:00.000Z", answered_by: OWNER },
    });
    expect(await store.answerSuggestion({ id: b.id, answer: "dismiss", reason: null, by: OWNER })).toMatchObject({
      answered: true, suggestion: { state: "dismissed", answer_reason: null, answered_at: "2026-12-04T09:01:00.000Z", answered_by: OWNER },
    });
    expect(await store.answerSuggestion({ id: "sg_none", answer: "accept", reason: null, by: OWNER })).toBeNull();
  });

  it("a second answer keeps the first answer's state, reason, time and actor", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T09:00:00.000Z"));
    const s = await store.insertSuggestion(sample(1));
    const first = (await store.answerSuggestion({ id: s.id, answer: "dismiss", reason: "not now", by: OWNER }))!;
    clock.advance(60_000);
    const again = await store.answerSuggestion({ id: s.id, answer: "accept", reason: "changed my mind", by: "local:someone" as UserId });
    expect(again).toEqual({ answered: false, suggestion: first.suggestion });
    expect(first.suggestion).toMatchObject({ state: "dismissed", answer_reason: "not now", answered_at: "2026-12-04T09:00:00.000Z", answered_by: OWNER });
    expect((await store.listSuggestions(10))[0]).toEqual(first.suggestion);
  });
});

describe("who creates suggestions", () => {
  it("only the store and the suggest schedule action call insertSuggestion or write controller_suggestions rows", () => {
    const hits = (pattern: string) => execFileSync("git", ["grep", "-l", "-E", pattern, "--", "src"], { cwd: `${import.meta.dirname}/..`, encoding: "utf8" }).trim().split("\n");
    const allowed = [
      "src/impl/store/sql/suggestions.ts",
      "src/impl/store/sql/sql-factory-store.ts",
      "src/interfaces/factory-store.ts",
      "src/controller/units/schedule/plugins/suggest/suggest-deps.ts",
    ];
    expect(hits("insertSuggestion|INSERT INTO controller_suggestions").filter((f) => !allowed.includes(f))).toEqual([]);
  });
});
