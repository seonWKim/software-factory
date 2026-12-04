// Suggestions (phase 1 of 3 of local-task-tk_022dfa9e): one `controller_suggestions` row per suggestion the factory
// makes its owner. `kind` is automate, feedback or link; `title` one line; `body` the pattern seen and why it helps;
// `evidence` the event ids or a short summary with counts and times; `proposed_action` what accepting would do;
// `state` new until the owner answers, then accepted or dismissed, with `answer_reason` (null when none),
// `answered_at` and `answered_by` (the owner's user ID, never a display name). Additive: a new table and its index,
// no backfill, no rows written, safe to rerun.

import { defineMigration } from "../migrate/migration.js";

const TABLE = "controller_suggestions";

const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
    id               TEXT NOT NULL PRIMARY KEY,
    kind             TEXT NOT NULL CHECK (kind IN ('automate', 'feedback', 'link')),
    title            TEXT NOT NULL,
    body             TEXT NOT NULL,
    evidence         TEXT NOT NULL,
    proposed_action  TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    state            TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'accepted', 'dismissed')),
    answer_reason    TEXT,
    answered_at      TEXT,
    answered_by      TEXT
  )`;

export default defineMigration({
  change: "additive",
  tables: [TABLE],
  async up(db) {
    await db.run(CREATE);
    await db.run(`CREATE INDEX IF NOT EXISTS ${TABLE}_created_at ON ${TABLE} (created_at)`);
  },
});
