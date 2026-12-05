import type { FactoryConfig } from "./config.js";
import type { Floor } from "./settings.js";
import { sameSlugMigrationOf, tableListFollowing } from "./migration-stamps.js";
export { freeMigrationStamps, takenStamps } from "./migration-stamps.js"; // the triage branch's step, beside the scope rule
// Type only: a value import of stats.ts would close an import cycle back to this file (phase.ts reads its constants).
import type { TierRuleResult } from "./stats.js";
import { type Run, type RunKind, type RunOutcome, type Tier, type Timestamp, type WorkItem } from "./types.js";

// Deterministic gate rules (control plane). Same input, same output.

/** Highest floor tier among the floors the allowed paths touch (either path contains the other). */
export function floorTier(paths: readonly string[], floors: readonly Floor[]): Tier | null {
  let tier: Tier | null = null;
  for (const f of floors) {
    const hit = paths.some((p) => p.startsWith(f.prefix) || f.prefix.startsWith(p.replace(/\*+$/, "")));
    if (hit && (tier === null || f.tier > tier)) tier = f.tier;
  }
  return tier;
}

/** Tier = max(agent judgment, floor, previous). Never lowered (design §3). */
export function effectiveTier(...tiers: (Tier | null | undefined)[]): Tier {
  return tiers.reduce<Tier>((max, t) => (t != null && t > max ? t : max), 1);
}

export function needsSpecApproval(tier: Tier, dials: FactoryConfig["dials"]): boolean {
  return tier >= dials.spec_gate_min_tier;
}

/**
 * Never for an incomplete PR, one whose implementer reports missing work (issue #229), whatever its tier. The setting
 * alone: the tier's merge record is read only at the merge itself (autoMergeStep), so this assumes it holds.
 */
export function canAutoMerge(tier: Tier, dials: FactoryConfig["dials"], incomplete = false): boolean {
  return autoMergeRefusal({ tier, max_tier: dials.auto_merge_max_tier, incomplete, gate_path: null, local: true, rule: "met", dropped_back: false }) === null;
}

export { AUTO_ACTOR } from "./types/coordination.js";
/** The lowest tier auto mode never approves or merges, whatever the settings say. */
export const AUTO_NEVER_TIER = 4;

/** One triage decision as auto mode reads it: its proposed default (null: none) and its owner-only flag. */
export interface AutoDecision {
  default: string | null;
  owner_only: boolean;
}

/**
 * Why auto mode leaves a spec for `/approve` (design 03-risk), or null when it approves it with each decision's
 * proposed default. Tier 4 and up, allowed paths that touch the gate list (`gate_path`, the first that does), and
 * an owner-only decision or one with no default always wait.
 */
export function autoApproveRefusal(o: { tier: Tier; decisions: readonly AutoDecision[]; gate_path: string | null }): string | null {
  if (o.tier >= AUTO_NEVER_TIER) return `a tier ${o.tier} spec always waits for \`/approve\``;
  if (o.gate_path !== null) return `its allowed paths touch the gate list (\`${o.gate_path}\`)`;
  if (o.decisions.some((d) => d.owner_only || d.default === null)) return "it has a decision only the owner can make";
  return null;
}

/** What each result of the tier rule (tierRule; its numbers are TIER_RULE_SAMPLE and TIER_RULE_MAX_BAD) says in a refusal. */
const RULE_REFUSAL: Record<Exclude<TierRuleResult, "met">, string> = {
  too_few: "has fewer than 50 merges",
  not_met: "has more than 1 reverted or fixed-forward merge, or a critical verdict, in its last 50",
  never: "never qualifies",
};

/**
 * Why auto mode leaves a reviewed change for a person's merge (design 03-risk), or null when it merges it. Only a
 * local item merges by itself (there is no forge merge to call); tier 4 and up, a change that touches the gate list,
 * an incomplete change (issue #229) and a tier above `max_tier` (the `auto_merge_max_tier` setting) never do. Under
 * the setting, a tier merges only while its merge record holds: `dropped_back` (droppedBack: 2 of its last 20 merges
 * reverted or fixed forward) and a `rule` (tierRule over its last 50) other than met refuse it. The setting is never written.
 */
export function autoMergeRefusal(o: {
  tier: Tier; max_tier: number; incomplete: boolean; gate_path: string | null; local: boolean; rule: TierRuleResult; dropped_back: boolean;
}): string | null {
  if (!o.local) return "only a local item merges automatically; its PR waits for a person";
  if (o.tier >= AUTO_NEVER_TIER) return `a tier ${o.tier} change never merges automatically`;
  if (o.gate_path !== null) return `it touches the gate list (\`${o.gate_path}\`)`;
  if (o.incomplete) return "it is incomplete";
  if (o.tier > o.max_tier) return `its tier ${o.tier} is above auto_merge_max_tier (${o.max_tier})`;
  if (o.dropped_back) {
    // The numbers are DROP_BACK_BAD and DROP_BACK_SAMPLE (stats.ts).
    return `tier ${o.tier} dropped back: 2 or more of its last 20 merges were reverted or fixed forward`;
  }
  if (o.rule !== "met") return `tier ${o.tier} does not meet the auto-merge rule: it ${RULE_REFUSAL[o.rule]}`;
  return null;
}

/** One run per (item, kind, loop, restart): re-enqueueing the same step is a no-op. */
export function runKey(item: Pick<WorkItem, "id" | "loop_count" | "restart_count">, kind: RunKind): string {
  return `${item.id}:${kind}:l${item.loop_count}:r${item.restart_count}`;
}

/**
 * The key of the automatic retry of the run with key `key`: the step's first key plus `:a<n>`, n counting
 * the retries of that step. Derived from the failed run alone, so applying it twice asks for the same key.
 */
export function retryKey(key: string): string {
  const m = key.match(/^(.*):a(\d+)$/);
  return m ? `${m[1]}:a${Number(m[2]) + 1}` : `${key}:a1`;
}

/** Whether two run keys belong to the same step (the same first run and its automatic retries). */
export function sameStep(a: string, b: string): boolean {
  return stepKey(a) === stepKey(b);
}

function stepKey(key: string): string {
  return key.replace(/:a\d+$/, "");
}

/** Wait before retry number `attempt` (1 = first retry): base × 2^(attempt−1), never more than max. */
export function retryDelayMs(attempt: number, base_ms: number, max_ms: number): number {
  return Math.min(max_ms, base_ms * 2 ** Math.max(0, attempt - 1));
}

/**
 * Why a run failed, for the retry budget (design §5 Restarts): a usage or rate limit is not an attempt, and
 * neither is a missing model credential (`setup_missing`, which the worker requeues and never stores for an agent
 * run); a pre-push check whose failing test files also fail on the base branch (`checks_env`) spends neither
 * budget and has its own cap, CHECKS_ENV_LIMIT per item; infra failures (lease loss, timeout, exception, and a
 * stall: the model printed nothing for `stall_ms`, decision of 2026-11-23) count toward `max_restart`; anything else
 * is the task's own failure and counts toward `max_attempts`. A run with no outcome (cancelled) is a task failure; a
 * run an accepted interactive takeover cancelled (`takenOver`) is left out of the step's counts by `retryOrBlock`.
 */
export type FailureClass = "rate_limited" | "checks_env" | "setup_missing" | "infra" | "task";

export function failureClass(outcome: RunOutcome | null): FailureClass {
  if (outcome?.status !== "failed") return "task";
  if (outcome.error_code === RATE_LIMITED || outcome.error_code === GITHUB_RATE_LIMITED) return "rate_limited";
  // The worker stores a stall with `infra: false`; it is infra all the same.
  if (outcome.error_code === AGENT_STALLED) return "infra";
  if (outcome.error_code === CHECKS_ENV) return "checks_env";
  if (outcome.error_code === SETUP_MISSING) return "setup_missing";
  return outcome.infra ? "infra" : "task";
}

/**
 * The error code on the outcome of a queued implement or update run that an accepted interactive takeover cancelled
 * (design §5 Restarts, 2026-11-19). The run stays `cancelled`; the outcome only marks it as no attempt.
 */
export const INTERACTIVE_TAKEOVER = "interactive_takeover";
export const TAKEOVER_OUTCOME: RunOutcome = {
  status: "failed", error_code: INTERACTIVE_TAKEOVER, detail: "an interactive task took the item over before the run started", infra: false,
};

/** Whether an accepted interactive takeover cancelled the run: it counts toward neither max_attempts nor max_restart. */
export function takenOver(run: Pick<Run, "status" | "outcome">): boolean {
  return run.status === "cancelled" && run.outcome?.status === "failed" && run.outcome.error_code === INTERACTIVE_TAKEOVER;
}

/**
 * True when a plain retry is likely to clear the failed run's outcome (design 05-alarms, held items): a usage or
 * rate limit, or an infra failure (a stall included). Any other failure is the task's own, which a retry alone repeats.
 * A missing model credential (`setup_missing`) is neither: no retry succeeds until the owner adds the credential.
 */
export function retryClears(outcome: RunOutcome | null): boolean {
  const c = failureClass(outcome);
  return c === "rate_limited" || c === "infra";
}

/**
 * The error code of a run whose agent printed nothing for `stall_ms` while no tool call was open (design §5
 * Restarts). An infra failure, retried with backoff; STALL_STREAK_HOLD in a row in one step hold the item. When no
 * other running run got model output either (`stallIsGlobal`), it also pauses every claim (`model_stall`) until a
 * probe on the cheap model answers.
 */
export const AGENT_STALLED = "agent_stalled";

/** The stalls in a row in one step that hold its item (`recurring_failure`, design 05-restarts, 2026-11-23). */
export const STALL_STREAK_HOLD = 3;

/** The stalls in a row that end `step` (its runs, oldest first), read from the run history; any other outcome ends it. */
export function stallStreak(step: readonly Pick<Run, "outcome">[]): number {
  const last = step.findLastIndex((r) => r.outcome?.status !== "failed" || r.outcome.error_code !== AGENT_STALLED);
  return step.length - 1 - last;
}

/**
 * Whether a stall at `stalledAt` (ms) is the model's (design 05-restarts, decision of 2026-11-20): no running run's
 * last model output (`latest`, the store's latest; null: none got any) is within `stall_ms` of it.
 */
export function stallIsGlobal(latest: Timestamp | null, stalledAt: number, stall_ms: number): boolean {
  return latest === null || Date.parse(latest) <= stalledAt - stall_ms;
}

/**
 * The claim pause of a stall (design §5 Restarts): its row holds the next probe time, and claims stay paused
 * past it until a probe answers (`MODEL_ANSWERED`). `MODEL_STALL_SINCE` reads when the pause began.
 */
export const MODEL_STALL = "model_stall" as const;
export const MODEL_STALL_SINCE = "model_stall_since" as const;
/** The time of the last probe that got an answer: it ends a stall pause whose probe time it is not before. */
export const MODEL_ANSWERED = "model_answered" as const;

/**
 * The error code of an implement run whose pre-push check failed twice and whose failing test files fail the
 * same way on a clean checkout of the base commit (design §5 Restarts, decided 2026-11-07): the environment's
 * fault (a timeout under load, a broken base), not the branch's. Its own failure class; nothing is pushed.
 */
export const CHECKS_ENV = "checks_env";

/** The `checks_env` runs an item is requeued for, counted over its whole run history; the next one blocks it. */
export const CHECKS_ENV_LIMIT = 2;

/** The error code of a run stopped by a usage or rate limit. */
export const RATE_LIMITED = "rate_limited";

/**
 * The error code of a forge REST rate limit (decided 2026-11-07): a 403 or 429 that names the primary or the
 * secondary limit, or the client's own refusal with no calls left before the reset. Not an attempt and not a
 * restart (failureClass `rate_limited`); it sets the `github_rate_limit` claim pause until the reset, and its retry
 * waits for the later of its backoff and the pause end. Never `forge_auth`: the credentials were not refused.
 */
export const GITHUB_RATE_LIMITED = "github_rate_limited";
/** The claim pause of a forge rate limit: no implement, update or review claim, and no forge poll, until it ends. */
export const GITHUB_RATE_LIMIT = "github_rate_limit" as const;

const RESETS_AT = "GitHub rate limit, calls resume at ";

/** The broker's message for a forge rate limit: the check or tool, then the reset time the worker reads back. */
export function githubRateLimitMessage(what: string, reset_at: string): string {
  return `${what}: ${RESETS_AT}${reset_at}`;
}

/** The reset time a `githubRateLimitMessage` carries; null when the text carries none. */
export function githubRateLimitReset(detail: string): Timestamp | null {
  const at = detail.split(RESETS_AT)[1]?.split(/\s/)[0] ?? "";
  return at !== "" && Number.isFinite(Date.parse(at)) ? (at as Timestamp) : null;
}

/**
 * The error code of a forge 401 or 403 (preflight, push or PR). A task failure; it also pauses implement-type
 * claims for every worker (the `forge_auth` claim pause, design §5 Restarts), and its retry waits for the pause.
 */
export const FORGE_AUTH = "forge_auth";

/** The error code of a failed implement preflight check; the detail starts with the check's name. */
export const PREFLIGHT_FAILED = "preflight_failed";

/**
 * The error code of a failed push_access or pr_api preflight check that is not a 401/403 (decided 2026-11-07,
 * issue #216): a revoked permission or a forge that does not answer fails every implement run the same way. A
 * task failure; like `forge_auth` it pauses implement-type claims for every worker, in its own claim pause row
 * (`preflight_access`), and its retry waits for the pause. The detail starts with the check's name.
 */
export const PREFLIGHT_ACCESS = "preflight_access";

/**
 * The error code of a run whose git call, push, forge preflight or model request could not reach its host: a DNS
 * or connect error (design §5 Restarts, network pause). Not a failure of the run at all: the worker puts the run
 * back in the queue with its attempt unchanged and starts the `network` claim pause, so it never counts toward
 * max_restart or max_attempts and never reaches the repeated-failure rule. The detail names the host only.
 */
export const NETWORK_UNAVAILABLE = "network_unavailable";

/**
 * The claim pause of a dead network (design §5 Restarts), a probe pause like `model_stall`: its row holds the next
 * probe time, claims of every kind stay paused past it until a probe passes. `NETWORK_SINCE` reads when it began.
 */
export const NETWORK = "network" as const;
export const NETWORK_SINCE = "network_since" as const;
/** When the last network probe passed (or the pause was ended by hand): ends a network pause not after it. */
export const NETWORK_ANSWERED = "network_answered" as const;

/**
 * The claim pauses that end when a probe passes, not at a time, with their two helper rows: when the pause began
 * and when it was last answered. One store code path and one controller probe step serve both.
 */
export const PROBE_PAUSES = {
  [MODEL_STALL]: { since: MODEL_STALL_SINCE, answered: MODEL_ANSWERED },
  [NETWORK]: { since: NETWORK_SINCE, answered: NETWORK_ANSWERED },
} as const;
export type ProbePause = keyof typeof PROBE_PAUSES;

/** The probe pause `name` is, or helps (its since or answered row); null for any other claim pause. */
export function probePauseOf(name: string): ProbePause | null {
  for (const [pause, rows] of Object.entries(PROBE_PAUSES)) {
    if (name === pause || name === rows.since || name === rows.answered) return pause as ProbePause;
  }
  return null;
}

/**
 * The error code of a run whose agent runner found no model credential in the secret store (design §5 Restarts,
 * setup state, 2026-11-21). Not a failure of the run, like NETWORK_UNAVAILABLE: the worker puts an agent run back in
 * the queue with its attempt unchanged and starts the `model_credential` claim pause, so it is never retried and never
 * counts toward max_attempts, max_restart, the repeated-failure rule or an alarm.
 */
export const SETUP_MISSING = "setup_missing";

/**
 * The claim pause of a missing model credential (design §5 Restarts): no agent run (MODEL_RUN_KINDS) is claimed while
 * it is in effect. It has no end time: its row holds MODEL_CREDENTIAL_UNTIL until a worker whose check finds the
 * credential ends it. Not resumable by a person (RESUMABLE_PAUSES leaves it out): adding the credential ends it.
 */
export const MODEL_CREDENTIAL = "model_credential" as const;
export const MODEL_CREDENTIAL_UNTIL = "9999-12-31T23:59:59.999Z" as Timestamp;

/**
 * Whether `err` says no model credential is in the secret store: an Error whose `code` is SETUP_MISSING, as the
 * claude-code runner throws it (an adapter, it tags the error rather than import this module). Its message names
 * the secrets, never a value.
 */
export function isSetupMissing(err: unknown): err is Error {
  return err instanceof Error && (err as { code?: unknown }).code === SETUP_MISSING;
}

/** The network probe's first wait and its longest one (design §5 Restarts): 30 s, backing off to 5 min. */
export const NETWORK_PROBE_MS = { first: 30_000, max: 300_000 } as const;

/**
 * The wait before the next network probe after a failed one, `elapsed_ms` into the pause: retryDelayMs with the
 * probes made so far as the attempt, so the waits run 30 s, 30 s, 1 min, 2 min, 4 min, then 5 min each.
 */
export function networkProbeDelayMs(elapsed_ms: number): number {
  const probes = Math.floor(Math.log2(Math.max(1, elapsed_ms / NETWORK_PROBE_MS.first))) + 1;
  return retryDelayMs(probes, NETWORK_PROBE_MS.first, NETWORK_PROBE_MS.max);
}

/** The error codes a DNS or connect error turns into NETWORK_UNAVAILABLE; any other code keeps its own. */
const NETWORK_PRONE_CODES: readonly string[] = ["git_failed", "push_failed", PREFLIGHT_FAILED, PREFLIGHT_ACCESS, "exception"];

/** git's, curl's, ssh's and Node's words for a host that cannot be found or connected to; group 1 the host, if named. */
const UNREACHABLE: readonly RegExp[] = [
  /Could not resolve hostname\s+([\w.-]+)/i,
  /Could not resolve host:?\s*'?([\w.-]+)/i,
  /getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)/,
  /Failed to connect to\s+([\w.-]+)/i,
  /connect\s+(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\s+([\w.:[\]-]+)/,
  /unable to access '[a-z]+:\/\/(?:[^@/'\s]*@)?([\w.-]+)[^']*':\s*(?:Could not resolve|Failed to connect|Connection refused|Connection timed out|Network is unreachable|No route to host)/i,
  /Temporary failure in name resolution|Name or service not known|nodename nor servname provided|Network is unreachable|No route to host/i,
];

/**
 * The host a DNS or connect error names, or `unknown host` when it names none; null when `text` is not such an
 * error. Only the host is returned, never the rest of the text (it may hold a URL with a credential).
 */
export function unreachableHost(text: string): string | null {
  for (const re of UNREACHABLE) {
    const m = re.exec(text);
    if (m) return m[1] ?? "unknown host";
  }
  return null;
}

/** The detail of a NETWORK_UNAVAILABLE failure: the host only. */
export function networkDetail(host: string): string {
  return `could not reach ${host}`;
}

/**
 * A failure's code and detail with a DNS or connect error from git (fetch, push), the sandbox or the forge
 * preflight turned into NETWORK_UNAVAILABLE with the host as its detail. Every other failure, and every other
 * code (a rejected push, a git error that is not the network), comes back as it was.
 */
export function classifyNetwork(code: string, detail: string): { code: string; detail: string } {
  if (code === NETWORK_UNAVAILABLE) return { code, detail };
  const host = NETWORK_PRONE_CODES.includes(code) ? unreachableHost(detail) : null;
  return host === null ? { code, detail } : { code: NETWORK_UNAVAILABLE, detail: networkDetail(host) };
}

/**
 * When a failed run's automatic retry may be claimed (design §5 Restarts). A model rate limit: its reset (none:
 * `retry_max_ms` after the failure). A forge 401/403, a failed access check or a forge rate limit: the later of the
 * backoff and the pause end in `reset`. Else, a stall included, the backoff.
 */
export function retryNotBefore(o: {
  cls: FailureClass;
  code: string;
  failed_at: number;
  backoff_at: number;
  reset: Timestamp | null | undefined;
  retry_max_ms: number;
}): Timestamp {
  const at = (ms: number) => new Date(ms).toISOString() as Timestamp;
  if (o.cls === "rate_limited" && o.code !== GITHUB_RATE_LIMITED) return o.reset ?? at(o.failed_at + o.retry_max_ms);
  const pauseEnd = PAUSE_CODES.includes(o.code) && o.reset ? Date.parse(o.reset) : Number.NaN;
  return at(Number.isNaN(pauseEnd) ? o.backoff_at : Math.max(o.backoff_at, pauseEnd));
}

/** The codes whose retry waits for the claim pause the failure set (its end is the outcome's `reset_at`). */
const PAUSE_CODES: readonly string[] = [FORGE_AUTH, PREFLIGHT_ACCESS, GITHUB_RATE_LIMITED];

/** The implement preflight's checks, in order. Each failure's detail starts with `<check>: `. */
export const PREFLIGHT_CHECKS = ["push_access", "pr_api", "base_fetch"] as const;

/** The preflight check a failure's detail names (its `<check>: ` prefix); null when it names none. */
export function preflightCheck(detail: string): (typeof PREFLIGHT_CHECKS)[number] | null {
  const name = detail.split(":")[0]?.trim() ?? "";
  return (PREFLIGHT_CHECKS as readonly string[]).includes(name) ? (name as (typeof PREFLIGHT_CHECKS)[number]) : null;
}

/**
 * Implement failure codes never retried automatically (design §5 Restarts, decided 2026-11-02): the same spec
 * fails the same way. The item blocks on a human with `run_failed:implement:<code>`; `/retry` or `/revise` go on.
 */
export const NO_AUTO_RETRY: readonly string[] = ["no_commits", "scope_violation", "egress_blocked", "diff_too_large"];

/**
 * The block of an item whose implement, review or resolve run returned needs_human (decided 2026-11-07): the
 * agent hit something it cannot fix and asked the owner. Blocked on a human; no automatic retry.
 */
export const AGENT_NEEDS_HUMAN = "agent_needs_human";

/**
 * The block after two task failures in a row in one step with the same error code and the same detail line
 * (decided 2026-11-07): a third run would fail the same way. `/retry` starts the step with a fresh budget. Also
 * the block after two fast identical infra failures in a row (`repeatsFastInfraFailure`, issue #216).
 */
export const REPEATED_FAILURE = "repeated_failure";

/**
 * How long a run may take and still count as failing "at once" for the repeated infra failure rule (decided
 * 2026-11-07, issue #216): an infra failure that repeats within this of starting is not a passing hiccup.
 */
export const FAST_FAILURE_MS = 60_000;

/** The longest detail line the repeated-failure rule compares. */
export const FAILURE_LINE_CHARS = 200;

/** The part of a failure's detail the repeated-failure rule compares: its first line, up to 200 characters. */
export function failureLine(detail: string): string {
  return (detail.split(/\r?\n/)[0] ?? "").trim().slice(0, FAILURE_LINE_CHARS);
}

/**
 * Whether `run`, a task failure, repeats the step's previous task failure: same error code, same detail line.
 * `step`: the step's runs in order (the first run and its automatic retries), `run` among them. Rate limits and
 * infra failures (stalls included) are not task attempts, so they are skipped, neither counted nor breaking the row.
 */
export function repeatsLastFailure(step: readonly Pick<Run, "id" | "outcome">[], run: Pick<Run, "id" | "outcome">): boolean {
  const o = run.outcome;
  // A preflight_access failure pauses implement claims instead (issue #216): its retry waits, it never blocks.
  if (o?.status !== "failed" || failureClass(o) !== "task" || o.error_code === PREFLIGHT_ACCESS) return false;
  const before = step.slice(0, Math.max(0, step.findIndex((r) => r.id === run.id)));
  const prev = before.filter((r) => failureClass(r.outcome) === "task" && r.outcome !== null).at(-1)?.outcome;
  return prev?.status === "failed" && prev.error_code === o.error_code && failureLine(prev.detail) === failureLine(o.detail);
}

/**
 * Whether `run`, an infra failure, repeats the step's previous run at once (decided 2026-11-07, issue #216): the
 * run just before it in the step also failed as infra with the same error code and the same detail, and both
 * finished within FAST_FAILURE_MS of their start. Task failures, rate limits, stalls and `preflight_access` never
 * match; a run with no start or finish time, or with an empty detail, is not compared. `step`: the step's runs in order, `run` among them.
 */
export function repeatsFastInfraFailure(
  step: readonly Pick<Run, "id" | "outcome" | "started_at" | "finished_at">[],
  run: Pick<Run, "id" | "outcome" | "started_at" | "finished_at">,
): boolean {
  const infra = (r: Pick<Run, "outcome">) =>
    r.outcome?.status === "failed" && failureClass(r.outcome) === "infra" && r.outcome.error_code !== PREFLIGHT_ACCESS && r.outcome.error_code !== AGENT_STALLED ? r.outcome : null;
  const fast = (r: Pick<Run, "started_at" | "finished_at">) => {
    const took = Date.parse(r.finished_at ?? "") - Date.parse(r.started_at ?? "");
    return Number.isFinite(took) && took < FAST_FAILURE_MS;
  };
  const o = infra(run);
  const i = step.findIndex((r) => r.id === run.id);
  const prevRun = i > 0 ? step[i - 1]! : undefined;
  const prev = prevRun ? infra(prevRun) : null;
  // An empty detail says nothing about the cause, so two of them are not "the same failure".
  const same = o !== null && prev !== null && prev.error_code === o.error_code && o.detail.trim() !== "" && prev.detail.trim() === o.detail.trim();
  return same && fast(prevRun!) && fast(run);
}

/**
 * The kind of run behind an `agent_needs_human` or `repeated_failure` block, from the item's runs (oldest
 * first): the latest run that asked for a human, or the latest failed run. The item's fields cannot tell a
 * resolve block from an implement block. Undefined for any other block, or when no such run is found.
 */
export function blockingRunKind(blockedReason: string | null, runs: readonly Pick<Run, "kind" | "outcome">[]): RunKind | undefined {
  const asked = (r: Pick<Run, "outcome">) => r.outcome?.status === "succeeded" && r.outcome.data.needs_human != null;
  if (blockedReason === AGENT_NEEDS_HUMAN) return runs.filter(asked).at(-1)?.kind;
  if (blockedReason === REPEATED_FAILURE) return runs.filter((r) => r.outcome?.status === "failed").at(-1)?.kind;
  return undefined;
}

/** The forge branch that keeps a failed implement run's commits: under the branch prefix, one per run. */
export function wipBranchFor(item: Pick<WorkItem, "id">, prefix: string, runId: string): string {
  return `${prefix}wip/${item.id}/${runId}`;
}

/** The item's PR branch: an adopted PR's own head branch, else the factory branch `${prefix}${id}`. */
export function branchFor(item: Pick<WorkItem, "id"> & Partial<Pick<WorkItem, "head_branch">>, prefix: string): string {
  return item.head_branch ?? `${prefix}${item.id}`;
}

/**
 * The label that keeps a change a person opened out of the factory (design 2026-11-01). It counts only
 * when the person who added it has write permission (`approve_spec`), and only before adoption.
 */
export const SKIP_LABEL = "factory: skip";

export function workItemIdFromBranch(branch: string, prefix: string): string | null {
  return branch.startsWith(prefix) ? branch.slice(prefix.length) : null;
}

/**
 * The architecture ratchet lists (design 04-triage, decided 2026-11-16): one `*.json` file directly in
 * `tests/architecture/known-violations/`. Always writable, whatever allowed_paths says, since the architecture
 * tests refuse any growth in them and require a fixed entry to be removed. The folder is on the gate list, so
 * a change to it still needs a human merge.
 */
const RATCHET_LIST = /^tests\/architecture\/known-violations\/[^/]+\.json$/;

/**
 * The pure prefix test: `path` equals `a`, or sits under `a` when `a` ends in `/`. Overlap checks (coordination's
 * shared paths, hotspots, mechanical paths) use this, not `isCovered`, which also always covers the ratchet lists.
 */
export function isUnder(path: string, a: string): boolean {
  return path === a || (a.endsWith("/") && path.startsWith(a));
}

/**
 * A path is covered when it equals an allowed path, sits under an allowed path that ends in `/`, is a
 * ratchet list (RATCHET_LIST), is a migration or migration test with an allowed one's folder, component and
 * slug at any timestamp (sameSlugMigrationOf: the allowed one may write it as `<stamp>`; the implementer takes a free one),
 * or is a table-list file while an allowed path is a migration (tableListFollowing).
 * Shared by triage validation (`files_to_change`), the pre-push scope gate and the edit hook, so all use one rule.
 */
export function isCovered(path: string, allowed: readonly string[]): boolean {
  return RATCHET_LIST.test(path) || tableListFollowing(path, allowed) || allowed.some((a) => isUnder(path, a) || sameSlugMigrationOf(path, a));
}

/**
 * Run kinds that change an item's branch: implement (a first build and every review fix) and update.
 * An item never has two of these running at once (they push to the same branch); triage and review are never held back.
 */
export const IMPLEMENT_KINDS: readonly RunKind[] = ["implement", "update"];

/** A person's session (design §5, 2026-11-01): writes the item's branch like IMPLEMENT_KINDS, never claimed by a worker. */
export const INTERACTIVE: RunKind = "interactive";
/** Session error codes: `session abandon`, and the reaper's on an expired session lease (never requeued). */
export const SESSION_ABANDONED = "abandoned";
export const SESSION_LOST = "session_lost";
/** The blocked reason of an item whose session ended without a PR: RUNNING, blocked on a human, nothing queued. */
export const SESSION_RELEASED = "session_released";
/**
 * A run another code_version journaled, which this worker's code cannot resume: its retry starts over (issue #718). The
 * factory's own stop on a version switch, never a failure a person acts on (design 05-alarms, 2026-12-05).
 */
export const CODE_VERSION_RESTART = "code_version_restart";

/**
 * The paths two lists share: equal, or one under the other's folder (as the coordination cost's shared paths).
 * Not `isCovered`: a ratchet list is always writable, but it overlaps only a list that names it.
 */
export function pathsOverlap(a: readonly string[], b: readonly string[]): string[] {
  const out = new Set<string>();
  for (const x of a) for (const y of b) if (isUnder(y, x)) out.add(y); else if (isUnder(x, y)) out.add(x);
  return [...out].sort();
}

/**
 * Scope gate (design §4): given the NUL-separated output of
 * `git diff --name-only -z --no-renames <base>...HEAD` and the item's allowed_paths, returns every changed
 * path that no allowed path covers, sorted and without duplicates. Empty means the branch may be pushed.
 * `conflicts`: the files the base merge conflicted in (both sides changed them). They pass whatever
 * allowed_paths says (decision changed 2026-11-02): the base's side of a conflict is not the item's doing.
 * With `--no-renames` a rename shows as a delete of the old path plus an add of the new one, so both are checked.
 */
export function scopeViolations(nameOnlyZ: string, allowed: readonly string[], conflicts: readonly string[] = []): string[] {
  const changed = new Set(nameOnlyZ.split("\0").filter((p) => p.length > 0));
  const conflicting = new Set(conflicts);
  return [...changed].filter((p) => !conflicting.has(p) && !isCovered(p, allowed)).sort();
}

/**
 * Automatic resolve runs per base commit (design §5 Merge conflict, decided 2026-11-02). A constant, not a
 * config key. A human `/resolve` does not count toward it.
 */
export const AUTO_RESOLVE_LIMIT = 2;

const AUTO_RESOLVE_KEY = /^(.+):resolve:auto:([^:]+):(\d+)$/;

/** The run key of automatic resolve number `attempt` (1-based) of item `id` for base commit `baseSha`. */
export function autoResolveKey(id: string, baseSha: string, attempt: number): string {
  return `${id}:resolve:auto:${baseSha}:${attempt}`;
}

/** The parts of an automatic resolve key; null for any other key (a human `/resolve`, another kind). */
export function parseAutoResolveKey(key: string): { work_item_id: string; base_sha: string; attempt: number } | null {
  const m = AUTO_RESOLVE_KEY.exec(key);
  if (!m) return null;
  const attempt = Number(m[3]);
  return attempt >= 1 ? { work_item_id: m[1]!, base_sha: m[2]!, attempt } : null;
}

/** How many automatic resolve runs of item `id` for base commit `baseSha` the keys hold (distinct keys). */
export function autoResolveAttempts(keys: readonly string[], id: string, baseSha: string): number {
  return new Set(keys.filter((k) => {
    const p = parseAutoResolveKey(k);
    return p !== null && p.work_item_id === id && p.base_sha === baseSha;
  })).size;
}

/** The number of the next automatic resolve after `done` of them for one base commit; null at the limit. */
export function nextAutoResolveAttempt(done: number): number | null {
  return done < AUTO_RESOLVE_LIMIT ? done + 1 : null;
}
