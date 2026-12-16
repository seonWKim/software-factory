// GET /api/health and the app's health reads: the same checks as `factory doctor`, from the one implementation
// (doctorChecks, src/setup.ts), which the composition root passes in as `run`, plus the GitHub sync line
// (syncChecks), a store read. The report shows each check in plain words with its raw text as `detail` (reportRows).
// On the UI server a read never runs them: it answers the last stored run, and only a run request (POST
// /api/v1/health/run, the Run checks button) starts one (design 09-health, 2026-12-05). One run is shared between
// concurrent requests, and every message is egress-scanned before it leaves (design §9).

import { syncLeaseName } from "../core/lease.js";
import { readStoredProject } from "../core/project-labels.js";
import type { Clock } from "../interfaces/clock.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import { type Check, type CheckAction, type CheckStatus, checkStatus } from "../core/health-check.js";
import { Withholder } from "./withhold.js";

export const HEALTH_MIN_INTERVAL_MS = 60_000;

/** Below this share of the limit left, the sync line is a warn: optional reads wait for the reset on every replica. */
const LOW_SHARE = 0.1;

const grouped = new Intl.NumberFormat("en-US");

/**
 * The GitHub sync line (design 05-coordination, sync lease): the shared budget (`forge_budget`, plugin `plugin`) and
 * the replica holding `sync:github_issue:<project>`, from the store only, no GitHub call. Health shows the plain
 * `GitHub: 812 of 5,000 requests left this hour`; the raw `GitHub: 812/5000 left, resets 09:12, synced by replica
 * host:42` (reset in UTC) goes behind Details. A warn with no live holder or under 10% left. None while neither is
 * stored (no GitHub plugin selected, or nothing synced yet).
 */
export async function syncChecks(
  store: Pick<FactoryStore, "getCursor" | "getForgeBudget" | "getSyncLease">, repo: { owner: string; name: string }, plugin: string, now: Date,
): Promise<Check[]> {
  const project = await readStoredProject(store, repo);
  if (!project) return [];
  const [budget, lease] = [await store.getForgeBudget(project.key, plugin), await store.getSyncLease(syncLeaseName("github_issue", project.key))];
  if (!budget && !lease) return [];
  const holder = lease && Date.parse(lease.expires_at) > now.getTime() ? lease.owner : null;
  const left = budget ? `${budget.remaining}/${budget.limit} left, resets ${budget.reset_at.slice(11, 16)}` : "budget not reported yet";
  const low = budget !== null && Date.parse(budget.reset_at) > now.getTime() && budget.remaining < budget.limit * LOW_SHARE;
  const msg = `GitHub: ${left}, ${holder ? `synced by replica ${holder}` : "no replica holds the sync lease"}`;
  const requests = budget ? `GitHub: ${grouped.format(budget.remaining)} of ${grouped.format(budget.limit)} requests left this hour` : "GitHub: requests left not reported yet";
  const plain = holder ? requests : `${requests}; no worker syncs it now`;
  return [{ ok: holder !== null && !low, ...((holder === null || low) && { warn: true }), msg, plain }];
}

/** One finished run, messages as the checks wrote them. Never leaves this module unfiltered. */
interface RawRun {
  started_at: Date;
  checked_at: Date;
  checks: readonly Check[];
}

/**
 * One row of the report: `msg` is the sentence Health shows; `detail`, when the check has one, the raw text behind
 * Details; `action`, when the row offers one, what the page opens (the Add model credential dialog); `since` / `next`,
 * when the check names a time, its ISO instants (the page shows them in local time).
 */
interface HealthRow {
  status: CheckStatus;
  msg: string;
  detail?: string;
  action?: CheckAction;
  since?: string;
  next?: string;
}

/** What GET /api/health returns. Every `msg` and `detail` has passed through the Withholder. */
interface HealthReport {
  /** When the reported run finished; null while `pending`. */
  checked_at: string | null;
  checks: HealthRow[];
  /** No run has finished yet in this process (design 09-health): no checks; the page says the checks have not run. */
  pending: boolean;
  /** A run is going (someone asked for one): a newer report follows. */
  refreshing: boolean;
}

/**
 * An absolute file path in a check's text (after the start, a space or a bracket; not a GitHub API route after its
 * method): Health shows it only behind Details.
 */
const PATH = /(?<=^|[\s(])(?<!(?:GET|POST|PUT|PATCH|DELETE) )~?\/[^\s;,()'"]+/g;

/** A check as a report row: its `plain` sentence, else its text with every path moved behind Details, else its text. */
function row(c: Check): HealthRow {
  const plain = c.plain ?? c.msg.replace(PATH, "(path in Details)");
  const extra = { ...(c.action !== undefined && { action: c.action }), ...(c.since !== undefined && { since: c.since }), ...(c.next !== undefined && { next: c.next }) };
  return plain === c.msg ? { status: checkStatus(c), msg: c.msg, ...extra } : { status: checkStatus(c), msg: plain, detail: c.fix !== undefined && c.plain !== undefined ? `${c.msg}\n${c.fix}` : c.msg, ...extra };
}

/** A group's checks (one result, one `plain`) as one row: the first's, with every check's text behind Details. */
function groupRow(members: readonly Check[]): HealthRow {
  const first = row(members[0]!);
  return members.length === 1 ? first : { ...first, detail: members.map((c) => c.msg).join("\n") };
}

/**
 * The report's rows, in the checks' order (design 09-health, 2026-11-20): each check in plain words with its raw text as
 * `detail`, and every GitHub status-label check folded into one row where the first stood: "GitHub labels: all present",
 * or one warn "GitHub labels: N missing (run: npm run setup)" for N missing or unchecked, their lines in `detail`. The
 * checks of one `group` (one cause, such as the three sandbox lines) fold the same way into one row (2026-11-23).
 */
export function reportRows(checks: readonly Check[]): HealthRow[] {
  const labels = checks.filter((c) => c.label !== undefined);
  const missing = labels.filter((c) => !c.ok);
  const folded: HealthRow = missing.length === 0
    ? { status: "ok", msg: "GitHub labels: all present", detail: labels.map((c) => c.msg).join("\n") }
    : { status: "warn", msg: `GitHub labels: ${missing.length} missing (run: npm run setup)`, detail: missing.map((c) => c.msg).join("\n") };
  const groups = new Map<string, Check[]>();
  for (const c of checks) if (c.label === undefined && c.group !== undefined) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  return checks.flatMap((c) => {
    if (c.label !== undefined) return c === labels[0] ? [folded] : [];
    const members = c.group === undefined ? undefined : groups.get(c.group)!;
    if (members === undefined) return [row(c)];
    return c === members[0] ? [groupRow(members)] : [];
  });
}

/**
 * Without `serveStored()` (a bare deps object, as in tests), a read runs the checks at most once per `min_interval_ms`
 * (measured between run starts) and a request during a run waits for that run. After `serveStored()` (the UI server) a
 * read never runs them: it answers the stored run at once, and only `run()` starts one (design 09-health, 2026-12-05).
 * In-process state on purpose: it is the last result of a read-only probe for this process's own page, not shared state.
 */
export class HealthMonitor {
  private last: RawRun | null = null;
  private inflight: Promise<RawRun> | null = null;
  private onRequest = false;

  constructor(
    private readonly run: () => Promise<Check[]>,
    private readonly clock: Clock,
    readonly min_interval_ms = HEALTH_MIN_INTERVAL_MS,
  ) {}

  /** The latest run, starting one only when none is running and the last started `min_interval_ms` ago or more. */
  private latest(): Promise<RawRun> {
    if (this.inflight) return this.inflight;
    const now = this.clock.now();
    if (this.last && now.getTime() - this.last.started_at.getTime() < this.min_interval_ms) return Promise.resolve(this.last);
    return this.start(now);
  }

  /** One run, stored as the last when it ends; requests during it share it. */
  private start(started_at: Date): Promise<RawRun> {
    const p = this.runOnce(started_at).then((r) => {
      this.last = r;
      this.inflight = null;
      return r;
    });
    this.inflight = p;
    return p;
  }

  private async runOnce(started_at: Date): Promise<RawRun> {
    try {
      const checks = await this.run();
      return { started_at, checked_at: this.clock.now(), checks };
    } catch (err) {
      return this.failed(started_at, this.clock.now(), err);
    }
  }

  /** doctor would stop on this error; the report shows it as one FAIL instead (scanned like any message). */
  private failed(started_at: Date, checked_at: Date, err: unknown): RawRun {
    const checks = [{ ok: false, msg: `health checks could not finish: ${err instanceof Error ? err.message.slice(0, 120) : "error"}` }];
    return { started_at, checked_at, checks };
  }

  /**
   * From now on `report` answers the stored run at once and never starts one (design 09-health, 2026-12-05): `pending`
   * before any run ended. Only `runNow` runs the checks. No timer. A second call does nothing.
   */
  serveStored(): void {
    this.onRequest = true;
  }

  /**
   * Runs the checks now (the Run checks button, POST /api/v1/health/run), whatever the last run's age; a request
   * during a run waits for that run. Answers the report of the run it waited for. A run that throws is stored as one FAIL.
   */
  async runNow(scanner: EgressScanner): Promise<HealthReport> {
    await (this.inflight ?? this.start(this.clock.now()));
    return this.report(scanner);
  }

  private async current(): Promise<{ run: RawRun | null; refreshing: boolean }> {
    if (!this.onRequest) return { run: await this.latest(), refreshing: false };
    return { run: this.last, refreshing: this.inflight !== null };
  }

  /** The checks for the API as report rows (`reportRows`), every message and detail through the Withholder. */
  async report(scanner: EgressScanner): Promise<HealthReport> {
    const { run, refreshing } = await this.current();
    if (!run) return { checked_at: null, checks: [], pending: true, refreshing };
    const w = new Withholder(scanner);
    const checks: HealthRow[] = [];
    for (const c of reportRows(run.checks)) {
      // `since` and `next` are instants the checks computed, never outside text: they pass as they are.
      const { detail, ...rest } = c;
      const msg = (await w.plain(c.msg)).text;
      checks.push(detail === undefined ? { ...rest, msg } : { ...rest, msg, detail: (await w.plain(detail)).text });
    }
    return { checked_at: run.checked_at.toISOString(), checks, pending: false, refreshing };
  }
}
