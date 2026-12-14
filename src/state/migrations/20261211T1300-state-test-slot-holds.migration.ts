// Test slot holds beside waits (design 04-pre-push-gates): `worker_test_slot_waits` gains what the row is (`what`,
// `hold` or `wait`, an older row a wait), the run's `attempt`, the check `round`, the `cap` in force and the
// `started_at` of the wait or grant, and a unique key on (run_id, attempt, what, round, started_at), so a repeated
// write adds nothing. `waited_ms` holds a hold's ms too. Additive: columns and an index, no backfill (an older wait
// keeps null attempt, round, cap and start, which the key never matches); the column check and IF NOT EXISTS make a
// rerun change nothing.

import { defineMigration } from "../migrate/migration.js";
import { tableColumns } from "../migrate/copy-tables.js";

const TABLE = "worker_test_slot_waits";

const COLUMNS: readonly [string, string][] = [
  ["what", "TEXT NOT NULL DEFAULT 'wait'"],
  ["attempt", "INTEGER"],
  ["round", "TEXT"],
  ["cap", "INTEGER"],
  ["started_at", "TEXT"],
];

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    const have = await tableColumns(db, TABLE);
    for (const [name, type] of COLUMNS) if (!have.includes(name)) await db.run(`ALTER TABLE ${TABLE} ADD COLUMN ${name} ${type}`);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS worker_test_slot_waits_once ON ${TABLE} (run_id, attempt, what, round, started_at)`);
    await db.run(`CREATE INDEX IF NOT EXISTS worker_test_slot_waits_ended ON ${TABLE} (ended_at)`);
  },
});
