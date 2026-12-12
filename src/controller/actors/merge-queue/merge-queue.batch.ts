// The batch check's decision (design 10-event-driven, 2026-12-11): what a finished batch run's result asks of the
// merge queue, read from the result alone (never from which entries are still checking), so a repeat or a second
// replica plans the same moves.

import { sha256Hex } from "../../../shared/hash.js";
import type { MergeQueueEntry, MergeQueueStore } from "./merge-queue.store.js";

/** A run key carrying this is a batch check: the merge-check run drops a conflicting branch and goes on. */
export const BATCH_KEY = ":batch:";
/** The most entries one batch check takes. */
export const BATCH_CAP = 5;

export interface BatchPlan {
  /** Branches the run dropped for a conflict, with the files. */
  readonly dropped: readonly { branch: string; files: string[] }[];
  /** The branches the run merged and checked, in queue order. */
  readonly included: readonly string[];
  /**
   * `green`: each included branch passes. `base_red`: the base alone fails. `culprit`: one branch left and red, so it
   * is blamed. `split`: more than one left and red, so `first` is checked as a new batch and `second` waits in the
   * queue. `red`: any other red.
   */
  readonly next: "green" | "base_red" | "culprit" | "split" | "red";
  readonly first: readonly string[];
  readonly second: readonly string[];
}

export function planBatch(d: Record<string, unknown>): BatchPlan {
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const dropped = list(d.dropped).map((x) => ({ branch: String((x as { branch: unknown }).branch), files: list((x as { conflicts: unknown }).conflicts).map(String) }));
  const included = list(d.included).map(String);
  const half = Math.ceil(included.length / 2);
  const next = d.result === "green" ? "green" : d.why === "base_red" ? "base_red" : d.why !== "checks" ? "red" : included.length === 1 ? "culprit" : "split";
  return { dropped, included, next, first: included.slice(0, half), second: included.slice(half) };
}

/** What `decideBatch` needs of the merge queue unit: its store, the local merge, and the moves it makes. */
export interface BatchHost<Item> {
  readonly store: MergeQueueStore;
  readonly base: string;
  item(work_item_id: string): Promise<Item | null>;
  branchOf(item: Item): string;
  /** The head of the item's branch now, or null when it cannot be read. */
  headOf(item: Item): Promise<string | null>;
  startResolve(work_item_id: string, base_sha: string): Promise<void>;
  leave(e: MergeQueueEntry, reason: string): Promise<boolean>;
  baseRed(e: MergeQueueEntry, d: Record<string, unknown>): Promise<void>;
  checksRed(e: MergeQueueEntry, d: Record<string, unknown>): Promise<void>;
  /** Checks `members` (still checking under the old run) as the new batch `batch_id`. */
  startBatch(batch_id: string, members: readonly MergeQueueEntry[], items: ReadonlyMap<string, Item>): Promise<void>;
}

/**
 * A finished batch run (design 10-event-driven): a branch it dropped leaves with its conflict and starts its own
 * resolve run (the entries behind it stay in the batch); green passes the others in queue order; red with one branch
 * left blames it (`checksRed`); red with more marks each a suspect at its head (`suspect_head`, so a base that moves
 * does not batch it again before it passes alone), checks the first half as a new batch and returns the second half to the
 * queue. Green clears the mark. Every move is conditional on the member's run, so a repeat or a second replica moves each once. Returns
 * whether the queue should move on.
 */
export async function decideBatch<Item>(run: { idempotency_key: string; outcome?: { status: string; data?: Record<string, unknown> } | null }, h: BatchHost<Item>): Promise<boolean> {
  const key = run.idempotency_key;
  const members = (await h.store.byRunKey(key)).filter((e) => e.state === "checking" && e.run_key === key);
  const items = new Map<string, Item>();
  const byBranch = new Map<string, MergeQueueEntry>();
  for (const e of members) {
    const it = await h.item(e.work_item_id);
    if (!it) continue;
    items.set(e.entry_id, it);
    byBranch.set(h.branchOf(it), e);
  }
  const pick = (branches: readonly string[]) => branches.map((b) => byBranch.get(b)).filter((e) => e !== undefined);
  if (run.outcome?.status !== "succeeded" || !run.outcome.data) {
    for (const e of members) await h.leave(e, "its merge check could not run; run `factory merge` again");
    return members.length > 0;
  }
  const d = run.outcome.data;
  const plan = planBatch(d);
  for (const x of plan.dropped) {
    const e = byBranch.get(x.branch);
    const reason = `the merged commit conflicts in ${x.files.map((f) => `\`${f}\``).join(", ")}, so \`${h.base}\` did not move and the change left the merge queue; its resolve run starts`;
    if (e && (await h.leave(e, reason))) await h.startResolve(e.work_item_id, String(d.base_sha));
  }
  const heads = d.heads !== null && typeof d.heads === "object" ? (d.heads as Record<string, string>) : {};
  const first = byBranch.get(plan.included[0] ?? "");
  if (plan.next === "green") {
    for (const b of plan.included) {
      const e = byBranch.get(b);
      if (e) await h.store.move(e.entry_id, "checking", "passed", { heads: { [b]: heads[b]! }, suspect_head: null, ...(e === first ? { base_sha: String(d.base_sha) } : {}) }, key);
    }
  } else if (plan.next === "base_red" && first) await h.baseRed(first, d);
  else if (plan.next === "culprit" && first) await h.checksRed(first, d);
  else if (plan.next === "split") {
    for (const e of pick(plan.included)) await h.store.move(e.entry_id, "checking", "checking", { suspect_head: await h.headOf(items.get(e.entry_id)!) }, key);
    for (const e of pick(plan.second)) await h.store.move(e.entry_id, "checking", "queued", { run_key: null, base_sha: null }, key);
    // None left: a repeat of a result that already split.
    const half = pick(plan.first);
    if (half.length > 0) await h.startBatch(`mqb_${sha256Hex(`${key}\n${plan.first.join("\n")}`, 24)}`, half, items);
  } else if (plan.next === "red") {
    for (const e of pick(plan.included)) await h.leave(e, `its merge check came back red (\`${String(d.why)}\`); run \`factory merge\` again`);
  }
  return true;
}
