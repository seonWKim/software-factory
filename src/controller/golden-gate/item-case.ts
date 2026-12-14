// `golden add --item`: a local item's diff and base commit through the store and local git (design 06-measurement).
import type { StateChange, WorkItem, WorkItemId } from "../../shared/types.js";

/** The local git reads `golden add --item` needs, on the repo checkout. */
export interface LocalGit {
  /** The commit `ref` names, or null when it names none. */
  rev(ref: string): Promise<string | null>;
  /** `git diff from to`. */
  diff(from: string, to: string): Promise<string>;
  /** The merge-base of the base branch and `head`. */
  mergeBase(head: string): Promise<string>;
}

/**
 * What happened to a factory PR, from the store's records:
 * - `rejected`: the item closed with `close_reason: rejected` (a human closed the PR unmerged).
 * - `reverted`: merged, then a `reverted` row (design §6 revert tracking).
 * - `fixed_forward`: merged, then a `fixed_forward` row.
 * - `clean_merge`: merged, with neither row.
 * - `held`: anything else: the PR is open, or waits on a human.
 */
export type PrOutcome = "clean_merge" | "rejected" | "reverted" | "fixed_forward" | "held";

export interface PrRecord {
  /** Null for a local item (no PR). */
  pr_number: number | null;
  work_item_id: WorkItemId;
  outcome: PrOutcome;
  /** The human's merge or close row (actor ID only), or null when no human acted yet. */
  human_verdict: { reason: string; actor_id: string; record_id: string } | null;
  /** The latest `reverted` or `fixed_forward` row, or null. */
  revert_reason: { reason: string; record_id: string; detail: StateChange["detail"] } | null;
  /** IDs of the state_changes rows the outcome was read from, oldest first. */
  source_record_ids: string[];
}

const HUMAN_VERDICT_REASONS = new Set(["pr_merged", "pr_closed_unmerged"]);
const REVERT_REASONS = new Set(["reverted", "fixed_forward"]);

/** The item's outcome and the rows it was read from, the same for a PR and for a local item (`pr` null). */
export async function recordOf(store: { listStateChanges(id: WorkItemId): Promise<StateChange[]> }, item: WorkItem, pr: number | null): Promise<PrRecord> {
  const changes = await store.listStateChanges(item.id);
  const human = changes.filter((c) => HUMAN_VERDICT_REASONS.has(c.reason)).at(-1) ?? null;
  const revert = changes.filter((c) => REVERT_REASONS.has(c.reason)).at(-1) ?? null;

  let outcome: PrOutcome;
  if (item.stage === "CLOSED" && item.close_reason === "rejected") outcome = "rejected";
  else if (item.stage === "CLOSED" && item.close_reason === "completed") {
    outcome = revert ? (revert.reason as "reverted" | "fixed_forward") : "clean_merge";
  } else outcome = "held";

  const rev = revert && (outcome === "reverted" || outcome === "fixed_forward") ? revert : null;
  const sources = [human, rev].filter((c): c is StateChange => c !== null);
  return {
    pr_number: pr,
    work_item_id: item.id,
    outcome,
    human_verdict: human ? { reason: human.reason, actor_id: human.actor.id, record_id: human.id } : null,
    revert_reason: rev ? { reason: rev.reason, record_id: rev.id, detail: rev.detail } : null,
    source_record_ids: sources.map((c) => c.id),
  };
}

const ITEM_ROLES_REFUSED = ["triage"]; // a triage case needs its checks written by hand

export type ItemCase = { item: WorkItem; record: PrRecord; diff: string; base_sha: string } | { refused: string };

/** A local item, its diff and base commit, or a refusal. Merged: the merge commit against its first parent. Unmerged: the branch head against its merge-base. */
export async function readItemCase(store: { getWorkItem(id: WorkItemId): Promise<WorkItem | null>; listStateChanges(id: WorkItemId): Promise<StateChange[]> }, git: LocalGit | undefined, id: string, role: string): Promise<ItemCase> {
  if (ITEM_ROLES_REFUSED.includes(role)) return { refused: `--item cannot write a ${role} case: its checks are written by hand` };
  const item = await store.getWorkItem(id as WorkItemId);
  if (!item) return { refused: `work item ${id} is unknown` };
  if (!git) return { refused: "--item needs local git" };
  const merge = item.merge_sha === null ? null : await git.rev(item.merge_sha);
  if (merge !== null) {
    const base = await git.rev(`${merge}^1`);
    if (base === null) return { refused: `merge commit of ${id} has no parent` };
    return { item, record: await recordOf(store, item, null), diff: await git.diff(base, merge), base_sha: base };
  }
  const head = await git.rev(item.head_branch ?? `factory/${item.id}`);
  if (head === null) return { refused: `work item ${id} has neither a merge commit nor a branch` };
  const base = await git.mergeBase(head);
  return { item, record: await recordOf(store, item, null), diff: await git.diff(base, head), base_sha: base };
}
