// The base push reads (design 05-local-items, Local items; RFC 0015 M8): outbound's `push_base` actions, their tries
// their batch's, kept out of sql-factory-store.ts so that file stays within its line budget. Read-only.

import type { WorkItemId } from "../../../shared/types.js";
import type { BasePush, BasePushBacklog } from "../../../interfaces/factory-store.js";
import type { SqlDriver } from "../../../state/index.js";

export async function getBasePush(db: SqlDriver, work_item_id: WorkItemId): Promise<BasePush | null> {
  const [row] = await db.all(
    "SELECT seq, args, delivered_ref FROM outbound_actions WHERE action = 'push_base' AND work_item_id = ? ORDER BY seq DESC LIMIT 1", [work_item_id],
  );
  if (!row) return null;
  const [batch] = await db.all(
    "SELECT b.attempts, b.last_error FROM outbound_batch_intents i JOIN outbound_batches b ON b.id = i.batch_id WHERE i.intent_id = ?", [`act_${Number(row.seq)}`],
  );
  const args = JSON.parse(String(row.args)) as { base_ref: string; merge_sha: string };
  const done = row.delivered_ref === null ? null : (JSON.parse(String(row.delivered_ref)) as { pushed?: string; conflicts?: string[] });
  return {
    base_ref: args.base_ref, merge_sha: args.merge_sha,
    attempts: Number(batch?.attempts ?? 0), last_error: (batch?.last_error as string | null | undefined) ?? null,
    outcome: done === null ? null : done.pushed !== undefined ? "pushed" : "conflict", pushed_sha: done?.pushed ?? null,
  };
}

export async function listBasePushBacklogs(db: SqlDriver): Promise<BasePushBacklog[]> {
  // Per base, the rows after that base's newest pushed one (`{"pushed":…}`, local-git.ts), each pending or a
  // conflict. Grouped in code, in seq order, so a push to one base never clears another base's backlog.
  const rows = await db.all("SELECT args, delivered_ref FROM outbound_actions WHERE action = 'push_base' ORDER BY seq");
  const bases = new Map<string, BasePushBacklog>();
  for (const row of rows) {
    const base = (JSON.parse(String(row.args)) as { base_ref: string }).base_ref;
    const done = row.delivered_ref === null ? null : (JSON.parse(String(row.delivered_ref)) as { pushed?: string; conflicts?: string[] });
    if (done?.pushed !== undefined) { bases.delete(base); continue; }
    const b = bases.get(base) ?? { base_ref: base, waiting: 0, conflicts: null };
    b.waiting++;
    // In order, so the newest delivered conflict names the files.
    if (done !== null) b.conflicts = done.conflicts ?? [];
    bases.set(base, b);
  }
  return [...bases.values()];
}
