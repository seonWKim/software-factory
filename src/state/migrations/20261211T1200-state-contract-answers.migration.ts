// Rejected contract migrations (design 10-event-driven): `runtime_contract_rejections` takes one row per contract
// migration id the owner answered /reject, so the checkpoint stops asking about it. A new contract migration has a new
// id and asks again. Additive: a new table, no backfill (a rejection before this ran left no record).

import { defineMigration } from "../migrate/migration.js";

export default defineMigration({
  change: "additive",
  tables: ["runtime_contract_rejections"],
  async up(db) {
    await db.run(`CREATE TABLE IF NOT EXISTS runtime_contract_rejections (
    contract_id TEXT PRIMARY KEY,
    rejected_at TEXT NOT NULL
  )`);
  },
});
