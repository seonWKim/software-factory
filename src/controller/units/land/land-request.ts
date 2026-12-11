// `factory land <branch>` (design 10-event-driven, the merge queue): the request half, which the land unit
// (land.unit.ts) reads back. A branch built by hand has no work item, so a direct push to main was the only way to land
// it, which moves the base under the merge queue. This creates the item the queue takes: one local item per branch head
// (its source id is a hash of the branch and its head sha, the pattern of LocalSource.fileIssue, so a second run for the
// same head finds it), with `head_branch` the branch, approved by the owner, and its review queued (review first). A
// branch that conflicts with the base is refused here, with the files, before anything is stored. Store reads and
// writes only, each conditional, so a retry or a second process changes nothing twice. The `land.branch` capability
// (src/ui/land-api.ts) is given this through the composition root, so the dashboard route imports no controller code.

import { sha256Hex } from "../../../shared/hash.js";
import type { UserId, WorkItem, WorkItemId } from "../../../shared/types.js";
import type { Ctx } from "../context.js";

/** The controller's store, as its units see it (no import of the legacy interfaces folder). */
type FactoryStore = Ctx["k"]["d"]["store"];

/** The reason of the owner's state change that asks for the branch's review and then its entry in the merge queue. */
export const LAND_REQUESTED = "land_requested";

/** What the request reads of the factory repo: the branch's head and the files it conflicts in with the base (the sandbox's local reads, no network). */
export interface LandGit {
  /** The commit of the local branch, or null when there is none. */
  head(branch: string): Promise<string | null>;
  /** The paths the branch conflicts in when merged into the local base (sorted; empty: it merges cleanly), or null when either branch is missing. */
  conflicts(branch: string): Promise<string[] | null>;
}

export interface LandDeps {
  store: Pick<FactoryStore, "createWorkItem" | "getWorkItemBySource" | "transition">;
  git: LandGit;
  /** The owner: the CLI identity, whose owner check ran before this. */
  user: UserId;
  project: string;
  base: string;
}

export type LandResult =
  | { ok: true; id: WorkItemId; created: boolean; head_sha: string }
  | { ok: false; error: string };

/** The files a conflicting branch is refused with, in the words of the local merge's refusal. */
export function landConflictText(branch: string, base: string, conflicts: readonly string[]): string {
  return [
    `\`${branch}\` does not merge cleanly into the local \`${base}\`, so nothing was queued. Conflicting files:`,
    "",
    ...conflicts.map((f) => `- \`${f}\``),
    "",
    `\`${branch}\` is a local branch of this repository: merge \`${base}\` into it and commit the resolution there, then run \`factory land ${branch}\` again`,
  ].join("\n");
}

/** The item's source id for one branch head. */
const sourceIdOf = (branch: string, head: string): string => `local-land-${sha256Hex(`${branch}\n${head}`, 16)}`;

/**
 * Creates (or finds) the item for the branch's current head and queues its review. Safe to run twice: the item is
 * keyed on its source, the move is conditional on the version read, and the review run is keyed on the item and head.
 */
export async function landBranch(d: LandDeps, input: { branch: string; title?: string | undefined }): Promise<LandResult> {
  const branch = input.branch.trim();
  if (branch === "") return { ok: false, error: "land needs a branch name" };
  const head = await d.git.head(branch);
  if (head === null) return { ok: false, error: `the factory repo has no local branch \`${branch}\`` };
  const id = sourceIdOf(branch, head);
  let item: WorkItem | null = await d.store.getWorkItemBySource("local", id);
  if (item === null) {
    const conflicts = await d.git.conflicts(branch);
    if (conflicts === null) return { ok: false, error: `the factory repo has no local branch \`${branch}\` or base \`${d.base}\`` };
    if (conflicts.length > 0) return { ok: false, error: landConflictText(branch, d.base, conflicts) };
  }
  const title = input.title?.trim() || `Land ${branch}`;
  const source = { type: "local" as const, id, link: `local:${id}` };
  // `adopted` is the one way to set head_branch; its change_ref is cleared below, as a local item has none.
  const made = await d.store.createWorkItem(
    {
      source, title, requester_id: d.user, project: d.project, problem: `${title}\n\nLand the hand-built branch \`${branch}\` (at \`${head}\`) through the merge queue.`, resources: [source.link],
      adopted: { change_ref: `land:${id}`, head_branch: branch, head_sha: head, allowed_paths: [], tier: null },
    },
    { kind: "user", id: d.user },
  );
  item = made.item;
  // A first run, or a run that died between the create and this move: still holding the placeholder change_ref.
  // Review first (wi_7f6caf83's approved decision): the review runs on the branch; the land unit queues it once it passed.
  if (item.change_ref !== null) {
    await d.store.transition({
      id: item.id, expected_version: item.version, actor: { kind: "user", id: d.user }, reason: LAND_REQUESTED,
      patch: { change_ref: null, blocked_on: "none", blocked_reason: null }, detail: { branch, head_sha: head },
      enqueue: { kind: "review", idempotency_key: `${item.id}:review:land:${head}`, input: { ci_checks: [] } },
    });
  }
  return { ok: true, id: item.id, created: made.created, head_sha: head };
}
