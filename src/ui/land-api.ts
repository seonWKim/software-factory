// `factory land <branch>` (design 10-event-driven, the merge queue): the request half. A branch built by hand has no work
// item, so a direct push to main was the only way to land it, which moves the base under the merge queue. This creates
// the item the queue takes: one local item per branch head (its source id is a hash of the branch and its head sha,
// the pattern of LocalSource.fileIssue, so a second run for the same head finds it), with `head_branch` the branch,
// waiting for its merge (merge_pending) and approved by the owner. A branch that conflicts with the base is refused here,
// with the files, before anything is stored. The controller's land unit (src/controller/units/land/) enters the item
// in the queue; the queue lands it only after its merge check is green. Store reads and writes only, each conditional,
// so a retry or a second process changes nothing twice.

import { sha256Hex } from "../shared/hash.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { UserId, WorkItem, WorkItemId } from "../shared/types.js";
import type { ApiResult } from "./api.js";

/** The reason of the state change that asks the land unit to enter the item (the unit's own constant: tests/land.test.ts checks they agree). */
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
  /** The owner: the CLI identity or the page's factory user, whose owner check ran before this. */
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
 * Creates (or finds) the item for the branch's current head and leaves it waiting for the queue. Safe to run twice:
 * the item is keyed on its source, and the move to merge_pending is conditional on the version read.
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
  if (item.change_ref !== null) {
    await d.store.transition({
      id: item.id, expected_version: item.version, actor: { kind: "user", id: d.user }, reason: LAND_REQUESTED,
      patch: { change_ref: null, blocked_on: "human", blocked_reason: "merge_pending" }, detail: { branch, head_sha: head },
    });
  }
  return { ok: true, id: item.id, created: made.created, head_sha: head };
}

/** What the dashboard's server holds to land a branch: the request's dependencies once the owner check passed (null: refused with the reason). Built where the sandbox is (compose.ts); absent: the route is a 405. */
export interface UiLand {
  deps(): Promise<LandDeps | { refusal: string }>;
}

/** POST /api/v1/land with `{ "branch": <name>, "title"?: <text> }`, after the request guards: the same request as `factory land`. */
export async function landPost(land: UiLand, body: unknown): Promise<ApiResult> {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (typeof b.branch !== "string" || b.branch.trim() === "") return { status: 400, value: { error: "branch must be a local branch name" } };
  if (b.title !== undefined && typeof b.title !== "string") return { status: 400, value: { error: "title must be text" } };
  const deps = await land.deps();
  if ("refusal" in deps) return { status: 403, value: { error: deps.refusal } };
  const r = await landBranch(deps, { branch: b.branch, title: b.title as string | undefined });
  return r.ok ? { status: 200, value: { work_item_id: r.id, created: r.created, head_sha: r.head_sha } } : { status: 409, value: { error: r.error } };
}
