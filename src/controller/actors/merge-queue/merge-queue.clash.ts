// The migration timestamp check (design 10-merge-queue, 2026-12-12): which waiting entries bring a migration whose
// timestamp main or an entry ahead already uses, found from file names before any check runs. Pure: the paths come
// from the caller. The naming test (tests/architecture/migration-naming.test.ts) stays the final check.

import { nextMinute, takenStamps } from "../../../shared/migration-stamps.js";

/** One live entry, as the clash check reads it. */
export interface ClashEntry {
  readonly entry_id: string;
  readonly work_item_id: string;
  /** Queued: it may leave. A checking or passed entry only holds its timestamps. */
  readonly waiting: boolean;
  /** The files its branch changed since it left the base. */
  readonly changed: readonly string[];
}

/** An entry that leaves the queue, and why: the clash and the fix. */
export interface Clash {
  readonly entry_id: string;
  readonly reason: string;
}

/**
 * The text of a clash that no check ran for, shared by the merge queue and the implement run's rename fallback.
 * `other` names who uses the timestamp (already quoted), `free` the next free minute.
 */
export function clashReason(path: string, stamp: string, other: string, free: string): string {
  return `its migration \`${path}\` uses the timestamp ${stamp}, which ${other} already uses, so no check ran and the change left the merge queue; rename the migration and its test to ${free} (the next free minute), then merge it again`;
}

/** The clashes among `entries` (in queue order) and the files on `base`: the earlier entry keeps a shared timestamp. */
export function migrationClashes(entries: readonly ClashEntry[], baseFiles: readonly string[], base: string): Clash[] {
  const onBase = takenStamps(baseFiles);
  const baseSet = new Set(baseFiles);
  // A file the base has under the same path is an edit, not a new migration.
  const added = entries.map((e) => ({ e, files: e.changed.filter((p) => !baseSet.has(p)).flatMap((path) => [...takenStamps([path]).keys()].map((stamp) => ({ path, stamp }))) }));
  const used = new Set([...onBase.keys(), ...added.flatMap((a) => a.files.map((f) => f.stamp))]);
  const held = new Map<string, { path: string; work_item_id: string }>();
  const clashes: Clash[] = [];
  for (const { e, files } of added) {
    const why = e.waiting ? files.map(({ path, stamp }) => {
      const main = onBase.get(stamp);
      // A branch that also changed the base's file (it renames that migration) passed its own naming test with both.
      const by = main !== undefined ? (e.changed.includes(main) ? null : `\`${main}\` on \`${base}\``) : null;
      const ahead = held.get(stamp);
      const other = by ?? (ahead && ahead.path !== path ? `\`${ahead.path}\` of ${ahead.work_item_id}, ahead of it in the merge queue,` : null);
      return other === null ? null : { path, stamp, other };
    }).find((c) => c !== null) : undefined;
    if (why) {
      let free = nextMinute(why.stamp);
      while (used.has(free)) free = nextMinute(free);
      clashes.push({
        entry_id: e.entry_id,
        reason: clashReason(why.path, why.stamp, why.other, free),
      });
      continue;
    }
    for (const f of files) if (!held.has(f.stamp)) held.set(f.stamp, { path: f.path, work_item_id: e.work_item_id });
  }
  return clashes;
}
