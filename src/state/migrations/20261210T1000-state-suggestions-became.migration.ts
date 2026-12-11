// Suggestions that became something (design 08-suggestions, phase 1 of 3 of local-task-tk_53668890):
// `controller_suggestions` takes the kinds skill, plugin and rule beside automate (a schedule's stored
// value), feedback and link, and the state `became` (accepted, and the thing it names was made). The CHECK lists of kind and
// state change, and SQLite cannot change a CHECK in place, so the table is rebuilt: built as
// `controller_suggestions_next`, every row copied as it is (kind and state kept, no backfill) and verified, then the
// old table is renamed to `legacy_controller_suggestions` (dropped by the legacy contract, 20261109T0900) and the new
// one takes its name, with the created_at index. A rerun finds the legacy table and changes nothing. This runs inside
// the migration transaction.

import { verifyCopy } from "../migrate/backup.js";
import { LEGACY_PREFIX, tableColumns, tableExists } from "../migrate/copy-tables.js";
import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_suggestions";
const NEXT = `${TABLE}_next`;
const LEGACY = `${LEGACY_PREFIX}${TABLE}`;
const INDEX = `${TABLE}_created_at`;

const BUILD = `CREATE TABLE IF NOT EXISTS ${NEXT} (
    id               TEXT NOT NULL PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('automate', 'feedback', 'link', 'skill', 'plugin', 'rule')),
    title            TEXT NOT NULL,
    body             TEXT NOT NULL,
    evidence         TEXT NOT NULL,
    proposed_action  TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    state            TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'accepted', 'dismissed', 'became')),
    answer_reason    TEXT,
    answered_at      TEXT,
    answered_by      TEXT
  )`;

export default defineMigration({
  change: "breaking",
  tables: [TABLE],
  async up(db) {
    if (await tableExists(db, LEGACY)) return;
    await db.run(BUILD);
    await db.run(`DELETE FROM ${NEXT}`); // half-filled by an interrupted run
    const cols = await tableColumns(db, TABLE);
    const list = cols.join(", ");
    await db.run(`INSERT INTO ${NEXT} (${list}) SELECT ${list} FROM ${TABLE}`);
    const problems = await verifyCopy(db, TABLE, NEXT, cols);
    if (problems.length > 0) throw new Error(`copy of ${TABLE} failed verification: ${problems.join("; ")}`);
    await db.run(`ALTER TABLE ${TABLE} RENAME TO ${LEGACY}`);
    await db.run(`ALTER TABLE ${NEXT} RENAME TO ${TABLE}`);
    await db.run(`DROP INDEX IF EXISTS ${INDEX}`); // it followed the renamed table
    await db.run(`CREATE INDEX IF NOT EXISTS ${INDEX} ON ${TABLE} (created_at)`);
  },
  async verify(db) {
    const out: string[] = [];
    if ((await db.all(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = '${INDEX}' AND tbl_name = '${TABLE}'`)).length === 0) out.push(`${INDEX} is not on ${TABLE}`);
    const kept = (await tableColumns(db, LEGACY)).join(", ");
    const [lost] = await db.all(`SELECT COUNT(*) AS n FROM (SELECT ${kept} FROM ${LEGACY} EXCEPT SELECT ${kept} FROM ${TABLE})`);
    if (Number(lost?.n) > 0) out.push(`${Number(lost?.n)} suggestions of ${LEGACY} are missing or changed in ${TABLE}`);
    return out;
  },
});
