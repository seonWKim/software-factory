import type { UnitOperations } from "../../router/unit.js";
import { canReadChangedFiles } from "../../../shared/local-merge-sandbox.js";
import { migrationClashes, type Clash, type ClashEntry } from "../../actors/merge-queue/merge-queue.clash.js";
import type { MergeQueueEntry } from "../../actors/merge-queue/merge-queue.store.js";
import type { Ctx } from "../context.js";
import { headOf } from "./suspects.js";

type WorkItem = NonNullable<Awaited<ReturnType<UnitOperations["local-merge"]["item"]>>>;

/**
 * The queue step's migration clash check (design 10-event-driven, 2026-12-12): each waiting entry whose new migration
 * has a timestamp the base or an entry ahead uses leaves (`leave`) with the reason, before any check runs. It reads
 * git objects only. What a branch changed is kept per head for the current base tip, as a cache: another replica
 * reads the same. What cannot be read raises no clash: the naming test still checks the merged result.
 * The check returns whether any entry left.
 */
export function clashCheck(c: Ctx) {
  let cache: { tip: string; base: readonly string[] | null; changed: Map<string, readonly string[]> } | null = null;

  const read = async (live: readonly MergeQueueEntry[], items: ReadonlyMap<string, WorkItem>): Promise<Clash[]> => {
    const sandbox = c.k.d.sandbox;
    const { path: repo, base_branch } = c.k.cfg.repo;
    const tip = await c.unit("local-merge").baseTip();
    if (tip === null || !canReadChangedFiles(sandbox)) return [];
    const kept = cache?.tip === tip ? cache : (cache = { tip, base: null, changed: new Map() });
    const entries: ClashEntry[] = [];
    for (const { entry_id, work_item_id, state } of live) {
      const item = items.get(entry_id);
      const head = item ? await headOf(c, item) : null;
      if (head === null) continue;
      let changed = kept.changed.get(head);
      if (!changed) {
        const paths = await sandbox.localChangedFiles({ repo, from: tip, to: head, since_fork: true });
        if (paths === null) continue;
        kept.changed.set(head, (changed = paths.filter((p) => p.endsWith(".migration.ts"))));
      }
      entries.push({ entry_id, work_item_id, waiting: state === "queued", changed });
    }
    if (!entries.some((e) => e.waiting && e.changed.length > 0)) return [];
    kept.base ??= await c.k.reader.baseFiles("src/");
    return kept.base === null ? [] : migrationClashes(entries, kept.base, base_branch);
  };

  return async (live: readonly MergeQueueEntry[], items: ReadonlyMap<string, WorkItem>, leave: (e: MergeQueueEntry, reason: string) => Promise<boolean>): Promise<boolean> => {
    if (!live.some((e) => e.state === "queued")) return false;
    let clashes: Clash[] = [];
    await c.k.guard("migration clash check", async () => {
      clashes = await read(live, items);
    });
    let left = false;
    for (const { entry_id, reason } of clashes) left = (await leave(live.find((e) => e.entry_id === entry_id)!, reason)) || left;
    return left;
  };
}
