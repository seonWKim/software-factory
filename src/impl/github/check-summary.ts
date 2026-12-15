// A commit's GitHub checks, read and summed up: for the CI gate (design §5 CI gate, 05-ci-gate Cancelled checks) and
// for main's own runs (design 05-alarms, main_checks). Kept out of github-forge.ts so that file stays under its line budget.

import type { PrCheckResult } from "../../shared/types.js";
import type { MainRun, MainRunsOptions, PrChecks } from "../../shared/forge.js";
import type { GitHubApi } from "../../interfaces/github-credentials.js";

export interface GhCheckRun {
  id: number;
  name: string;
  /** queued, in_progress, completed, waiting, requested, pending. */
  status: string;
  /** Set once completed: success, failure, neutral, cancelled, skipped, timed_out, action_required, stale, ... */
  conclusion: string | null;
  completed_at?: string | null;
  html_url?: string | null;
  output?: { annotations_count?: number };
}
export interface GhStatus {
  context: string;
  /** error, failure, pending, success. */
  state: string;
  updated_at?: string;
  target_url?: string | null;
}
/** One change of a branch's head (a push, a PR merge, ...), as the repository activity list gives it. */
interface GhActivity {
  after: string;
  timestamp: string;
  activity_type: string;
}

/** Check-run pages read per commit checks read, 100 each. */
const CHECK_PAGES = 3;
/** Check-run conclusions that do not fail the gate. */
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
/** Pushes to the base branch readMainRuns reads the checks of, and the most it reads while none of them has finished. */
const MAIN_PUSHES = 5;
const MAIN_PUSHES_MAX = 20;

/** Check-run conclusions of a job that was stopped, not failed by the code (design 05-ci-gate, Cancelled checks). */
const CANCELLED_CONCLUSIONS = new Set(["cancelled", "timed_out"]);

/** A finished check run that was cancelled or timed out. */
export function cancelledRun(r: { status: string; conclusion: string | null }): boolean {
  return r.status === "completed" && CANCELLED_CONCLUSIONS.has(r.conclusion ?? "");
}

/** A finished workflow run, job or check run whose conclusion fails the gate. */
export function failedRun(r: { status: string; conclusion: string | null }): boolean {
  return r.status === "completed" && !PASSING_CONCLUSIONS.has(r.conclusion ?? "");
}

/**
 * A check run its time limit stopped. GitHub Actions concludes such a job `cancelled`, as one a newer push stopped, and
 * says why only in the run's annotations ("The job has exceeded the maximum execution time of 20m0s").
 */
export function timedOutRun(r: { status: string; conclusion: string | null }, annotations: readonly { message?: string | null }[]): boolean {
  if (!cancelledRun(r)) return false;
  return r.conclusion === "timed_out" || annotations.some((a) => /exceeded the maximum execution time/i.test(a.message ?? ""));
}

/** Commit `commit`'s check runs (the latest per name, GitHub's default; at most CHECK_PAGES pages) and its commit statuses. */
export async function readCommitChecks(client: GitHubApi, base: string, commit: string): Promise<{ runs: GhCheckRun[]; statuses: GhStatus[] }> {
  const sha = encodeURIComponent(commit);
  const runs: GhCheckRun[] = [];
  for (let page = 1; page <= CHECK_PAGES; page++) {
    const r = await client.request<{ total_count: number; check_runs: GhCheckRun[] }>("GET", `${base}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    runs.push(...r.check_runs);
    if (r.check_runs.length < 100 || runs.length >= r.total_count) break;
  }
  const { statuses } = await client.request<{ statuses: GhStatus[] }>("GET", `${base}/commits/${sha}/status?per_page=100`);
  return { runs, statuses };
}

/**
 * Forge.mainRuns: one GET of the branch's activity, then each pushed head's checks, newest first, until one passed (5 pushes, up to 20 with `deeper`). The
 * activity and not the commit list: a push brings many commits and only its head has checks, and only the activity
 * gives the push time. Every GET is conditional, so a head that did not change costs no request of the budget.
 */
export async function readMainRuns(client: GitHubApi, base: string, branch: string, options: MainRunsOptions = {}): Promise<MainRun[]> {
  if (client.lowBudget()) return [];
  const activity = await client.request<GhActivity[]>("GET", `${base}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=${MAIN_PUSHES_MAX}`);
  const out: MainRun[] = [];
  for (const push of activity.filter((a) => a.activity_type !== "branch_deletion")) {
    const searching = out.some((r) => r.state !== "none") && out.every((r) => r.finished_at === null);
    if (out.length >= (options.deeper ? MAIN_PUSHES_MAX : MAIN_PUSHES) && !searching) break;
    const run = await mainRun(client, base, push);
    out.push(run);
    if (run.state === "passed") break;
  }
  return out;
}

/** One pushed head's checks as a MainRun; a cancelled check run's annotations are read to tell a time limit from a newer push. */
async function mainRun(client: GitHubApi, base: string, push: GhActivity): Promise<MainRun> {
  const { runs, statuses } = await readCommitChecks(client, base, push.after);
  const at = { sha: push.after, pushed_at: push.timestamp };
  const open = (state: "none" | "pending" | "cancelled"): MainRun => ({ ...at, state, finished_at: null, failed: [] });
  if (runs.length + statuses.length === 0) return open("none");
  if (runs.some((r) => r.status !== "completed") || statuses.some((s) => s.state === "pending")) return open("pending");
  const failed: MainRun["failed"] = [];
  let cancelled = false;
  for (const r of runs.filter(failedRun)) {
    const notes = r.conclusion === "cancelled" && r.output?.annotations_count
      ? await client.request<{ message?: string | null }[]>("GET", `${base}/check-runs/${r.id}/annotations?per_page=100`) : [];
    const timed_out = timedOutRun(r, notes);
    if (cancelledRun(r) && !timed_out) cancelled = true;
    else failed.push({ name: r.name, url: r.html_url ?? null, timed_out });
  }
  for (const s of statuses) if (s.state !== "success") failed.push({ name: s.context, url: s.target_url ?? null, timed_out: false });
  if (failed.length === 0 && cancelled) return open("cancelled");
  const finished_at = [...runs.map((r) => r.completed_at), ...statuses.map((s) => s.updated_at)].reduce<string>((a, t) => (t && t > a ? t : a), push.timestamp);
  return { ...at, state: failed.length ? "failed" : "passed", finished_at, failed };
}

/**
 * The CI gate's summary of a commit's checks: any failed check fails it (with the failed names, the cancelled ones
 * also in `cancelled`), else any pending one keeps it pending, else (none at all included) it passed. Failed checks
 * that were all cancelled while another still runs are pending: their workflow run cannot be rerun before it ends.
 */
export function summedUp(results: readonly PrCheckResult[]): PrChecks {
  const failed = results.filter((r) => r.result === "failed");
  const pending = results.some((r) => r.result === "pending");
  const cancelled = failed.filter((r) => r.cancelled).map((r) => r.name);
  if (failed.length && pending && cancelled.length === failed.length) return { state: "pending" };
  if (failed.length) return { state: "failed", failed: failed.map((r) => r.name), ...(cancelled.length ? { cancelled } : {}) };
  return pending ? { state: "pending" } : { state: "passed" };
}
