// Where an imported skill applies (design 11-plugin-import): the store write of plugins.skills.apply. It sets the row's
// `run_kinds` and `file_patterns` (JSON arrays) and touches no other column or row. No run reads them yet.

import { storeSql } from "../impl/store/sql/store-sql.js";
import type { FactoryStore } from "../interfaces/factory-store.js";

/** Sets the two choices on the skill row of `source` and `path` (a command row is not one); the row's name and source, or null when no row. */
export async function applySkillRef(
  store: FactoryStore, now: () => string, source: string, path: string, runKinds: readonly string[], filePatterns: readonly string[],
): Promise<{ name: string; source: string } | null> {
  const db = storeSql(store);
  const where = "source = ? AND path = ? AND kind = 'skill'";
  const found = await db.all(`SELECT name FROM ext_skill_refs WHERE ${where}`, [source, path]);
  if (found.length === 0) return null;
  await db.run(`UPDATE ext_skill_refs SET run_kinds = ?, file_patterns = ?, updated_at = ? WHERE ${where}`, [JSON.stringify(runKinds), JSON.stringify(filePatterns), now(), source, path]);
  return { name: String(found[0]!.name), source };
}
