// The claim's pure rules (design §5 Restarts and Pause, 05-dependencies), shared by the store's start decision
// (claimRun, the run scheduler) and the worker's bus claim (src/worker/claim.ts) so each rule lives once. The callers
// read the rows in their own claim transaction and pass them in; these functions only decide.

import { GITHUB_RATE_LIMIT, IMPLEMENT_KINDS, MODEL_STALL, NETWORK, PROBE_PAUSES, type ProbePause } from "./policy.js";
import type { ClaimPauseName, RunKind, Timestamp } from "./types.js";

/** The slot cap's one slot beyond `workers` (design §5, 2026-11-22): only these kinds take it, while `workers` runs of any kind run. */
export const EXTRA_SLOT_KINDS: readonly RunKind[] = ["merge-check"];

/** The slot cap (design §5): whether a run of `kind` fits with `used` slots taken; a merge check takes one slot beyond `count`. */
export function fitsSlot(used: number, count: number, kind: RunKind): boolean {
  return used < count || (count > 0 && used === count && EXTRA_SLOT_KINDS.includes(kind));
}

/** A project's cap on runs holding a worker (`project_workers`, held to `workers`): null for a project with none. */
export type ProjectCap = (project: string) => number | null;

/** The per-project cap (design 05-dependencies, Parallel workers): whether one more run of a project fits with `used` of its runs taken. No merge-check slot beyond it. */
export function fitsProject(used: number, cap: number | null): boolean {
  return cap === null || used < cap;
}

/** Each project's running, non-interactive runs (every process's), read in the claim's own transaction. Columns: project, n. */
export const PROJECT_RUNNING_SQL =
  "SELECT w.project AS project, COUNT(*) AS n FROM worker_runs r JOIN controller_work_items w ON w.id = r.work_item_id WHERE r.status = 'running' AND r.kind <> 'interactive' GROUP BY w.project";

/** The claim pause for a usage or rate limit: no claim of any kind until its time. */
export const RATE_LIMIT_PAUSE: ClaimPauseName = "rate_limit";
/** The claim pause for a forge 401/403: no implement-type claim. A second row of the same table (migration 4, both backends), so no schema change. */
const FORGE_AUTH_PAUSE: ClaimPauseName = "forge_auth";
/**
 * The claim pause for a push_access or pr_api preflight check that failed other than with a 401/403 (issue #216):
 * no implement-type claim, as for forge_auth. Its own row of the same table, so no schema change.
 */
const PREFLIGHT_ACCESS_PAUSE: ClaimPauseName = "preflight_access";
/** The `worker_claim_pauses` rows the claim reads (pauseAllows). */
export const CLAIM_PAUSES: readonly ClaimPauseName[] = [
  RATE_LIMIT_PAUSE, FORGE_AUTH_PAUSE, PREFLIGHT_ACCESS_PAUSE, GITHUB_RATE_LIMIT,
  MODEL_STALL, PROBE_PAUSES[MODEL_STALL].answered, NETWORK, PROBE_PAUSES[NETWORK].answered,
];
/** The `worker_pauses` row that pauses every worker loop (`workers pause --all`). */
export const ALL_WORKERS = "*" as const;

/** A probe pause is in effect while its next probe time is after the last answered probe (none: always). */
export function probeInEffect(probeAt: string | undefined, answeredAt: string | undefined): boolean {
  return probeAt !== undefined && probeAt > (answeredAt ?? "");
}

/**
 * The claim pauses at `now`, from the CLAIM_PAUSES rows (name → resume_at): null while a usage or rate limit, a model
 * stall or a dead network pauses every claim, for every item, on every replica (a probe pause holds until a probe
 * passes, not until a time). Else which kinds may start: no implement-type kind while the forge refuses the
 * credentials or a push_access or pr_api preflight check failed; no implement-type or review kind during a forge
 * rate limit (they call the forge on their way); triage and resolve still claim.
 */
export function pauseAllows(pauses: ReadonlyMap<string, string>, now: Timestamp): ((kind: RunKind) => boolean) | null {
  const active = (name: ClaimPauseName) => (pauses.get(name) ?? "") > now;
  const probing = (p: ProbePause) => probeInEffect(pauses.get(p), pauses.get(PROBE_PAUSES[p].answered));
  if (active(RATE_LIMIT_PAUSE) || probing(MODEL_STALL) || probing(NETWORK)) return null;
  const forge = active(FORGE_AUTH_PAUSE) || active(PREFLIGHT_ACCESS_PAUSE), forgeRate = active(GITHUB_RATE_LIMIT);
  return (kind) => {
    const writer = IMPLEMENT_KINDS.includes(kind);
    return !(writer && forge) && !(forgeRate && (writer || kind === "review"));
  };
}
