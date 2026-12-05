// The worker's bus claim (design 10-event-bus, 2026-12-06): a worker takes a run from a RunRequested on runs.requests.
// It subscribes as a competing consumer with capabilitiesOf, so the bus hands it only requests whose `requires` it
// meets, and offers only the kinds the claim checks let start now, so a paused worker or a full cap takes no request.
// The lease is one conditional update of worker_runs in the claim's transaction, under the claim lock, after the
// same checks read again there: the claim pauses and `workers pause` (as claimRun reads them) and the slot cap. The
// update names the request's run and attempt and needs the run still queued, so two workers, or a request published
// twice, lease the run once. A request the checks refuse in the transaction is left unacked: the bus hands it out
// again when its claim runs out. Holds and run order were decided by the run scheduler before it published.

import { type Claimed, type EventBus, SqlBus, ensureTopicTables } from "../bus/index.js";
import { GITHUB_RATE_LIMIT, IMPLEMENT_KINDS, INTERACTIVE, MODEL_STALL, NETWORK, PROBE_PAUSES, type ProbePause } from "../shared/policy.js";
import { addMs } from "../shared/time.js";
import type { ClaimPauseName, Run, RunId, RunKind, Timestamp, WorkerId } from "../shared/types.js";
import type { SqlDriver, SqlExecutor } from "../state/index.js";
import { type WorkerCapabilities, capabilitiesOf } from "./capabilities.js";
import RUNS_REQUESTS from "./topics/runs-requests.topic.js";

/** The consumer group of every worker: runs.requests is competing, one queue for all. */
const CLAIM_GROUP = "worker";

/** A merge check takes one slot beyond `workers` (design §5, 2026-11-18), as claimRun and the run scheduler count it. */
const EXTRA_SLOT_KINDS: readonly RunKind[] = ["merge-check"];
/** The claim pauses claimRun reads (design §5 Restarts), with when each ends. */
const PAUSES: readonly ClaimPauseName[] = [
  "rate_limit", "forge_auth", "preflight_access", GITHUB_RATE_LIMIT, MODEL_STALL, PROBE_PAUSES[MODEL_STALL].answered, NETWORK, PROBE_PAUSES[NETWORK].answered,
];
/** The `worker_pauses` row that pauses every worker loop (`workers pause --all`). */
const ALL_WORKERS = "*";

export interface BusClaimOptions {
  db: SqlDriver;
  id: WorkerId;
  clock: { now(): Date };
  /** The leased run as the store reads it, after the claim commits. */
  getRun: (id: RunId) => Promise<Run | null>;
  /** What this worker offers beside its kinds; absent: no sandbox, model or tool requirement is met but `sandbox=default`. */
  offers?: Omit<WorkerCapabilities, "kinds">;
}

export interface ClaimRequest {
  /** The kinds this loop claims now (claimableKinds). */
  kinds: readonly RunKind[];
  lease_ms: number;
  /** The factory's slot cap (the live `workers`). */
  workers: number;
}

export class BusClaim {
  private ready: Promise<void> | null = null;

  constructor(private readonly o: BusClaimOptions) {}

  /** Leases at most one requested run; null when no request this worker meets may start now. */
  async claim(r: ClaimRequest): Promise<Run | null> {
    const kinds = r.kinds.filter((k) => k !== INTERACTIVE);
    const offer = await this.o.db.transaction((tx) => startableKinds(tx, this.now(), this.o.id, kinds, r.workers));
    if (offer.length === 0) return null;
    const bus = await this.bus(offer);
    const [c] = await bus.consume(CLAIM_GROUP, RUNS_REQUESTS.name, 1);
    if (!c) return null;
    let leased: RunId | null | undefined;
    try {
      leased = await this.o.db.transaction((tx) => this.lease(tx, c, kinds, r));
    } catch (err) {
      await bus.nack(c, { retryable: true, code: "error", detail: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    if (leased === undefined) return null;
    await bus.ack(c);
    return leased === null ? null : this.o.getRun(leased);
  }

  /**
   * In one transaction under the claim lock: the checks again for the request's kind, then the conditional lease and
   * the run's attempt record. undefined: refused by the checks (left unacked); null: the run is no longer queued at
   * that attempt (acked); else the leased run.
   */
  private async lease(tx: SqlExecutor, c: Claimed, kinds: readonly RunKind[], r: ClaimRequest): Promise<RunId | null | undefined> {
    const p = c.message.payload as { run_id: RunId; attempt: number; kind: RunKind; work_item_id: string };
    await tx.all("SELECT name FROM worker_claim_locks WHERE name = ?", ["claim"]); // first: one claimer at a time, as claimRun
    const now = this.now();
    if (!(await startableKinds(tx, now, this.o.id, kinds, r.workers)).includes(p.kind)) return undefined;
    // One branch writer per item (architecture §4): an implement-type run waits while its item has one running.
    if (IMPLEMENT_KINDS.includes(p.kind) && (await tx.all(
      `SELECT id FROM worker_runs WHERE work_item_id = ? AND status = 'running' AND kind IN (${IMPLEMENT_KINDS.map(() => "?").join(", ")})`,
      [p.work_item_id, ...IMPLEMENT_KINDS],
    )).length > 0) return undefined;
    // A paused run's resume adds nothing to attempt (design §5 Pause), as claimRun.
    const n = await tx.run(
      `UPDATE worker_runs SET status = 'running', attempt = attempt + CASE WHEN paused_at IS NULL THEN 1 ELSE 0 END,
         lease_owner = ?, lease_token = lease_token + 1, lease_expires_at = ?, started_at = ?, updated_at = ?, paused_at = NULL, paused_by = NULL
       WHERE id = ? AND status = 'queued' AND attempt = ?`,
      [this.o.id, addMs(now, r.lease_ms), now, now, p.run_id, p.attempt],
    );
    if (n !== 1) return null;
    const [run] = await tx.all("SELECT lease_token FROM worker_runs WHERE id = ?", [p.run_id]);
    const [last] = await tx.all("SELECT MAX(attempt) AS n FROM worker_run_attempts WHERE run_id = ?", [p.run_id]);
    await tx.run(
      `INSERT INTO worker_run_attempts (run_id, attempt, lease_token, worker_id, status, started_at, finished_at, error_code,
         failure_class, tokens) VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL, NULL, 0)`,
      [p.run_id, Number(last?.n ?? 0) + 1, Number(run!.lease_token), this.o.id, now],
    );
    return p.run_id;
  }

  /** This worker's side of runs.requests, offering `kinds`; the topic's tables are made once if missing. */
  private async bus(kinds: readonly RunKind[]): Promise<EventBus> {
    const { db } = this.o;
    const offers = this.o.offers ?? { sandbox: "default", models: [], tools: [] };
    const bus = new SqlBus().component({
      db, component: "worker", topics: [RUNS_REQUESTS], consumerId: this.o.id, capabilities: capabilitiesOf({ ...offers, kinds }),
    });
    this.ready ??= ensureTopicTables({ dialect: db.dialect.name, all: (s, p) => db.all(s, p), run: (s, p) => db.run(s, p) }, [RUNS_REQUESTS])
      .then(() => bus.subscribe(CLAIM_GROUP, RUNS_REQUESTS.name, "latest"))
      .catch((err: unknown) => {
        this.ready = null;
        throw err;
      });
    await this.ready;
    return bus;
  }

  private now(): Timestamp {
    return this.o.clock.now().toISOString() as Timestamp;
  }
}

/**
 * Of `kinds`, the ones the claim checks let start at `now` (claimRun's rules, design §5 Restarts and Pause): none
 * while a usage or rate limit, a model stall or network probe, or `workers pause` (this worker's row or the all-flag)
 * pauses every claim; no implement-type kind while the forge refuses the credentials or a preflight check failed; no
 * implement-type or review kind during a GitHub rate limit. Then the slot cap: every kind waits at `workers` running
 * runs (not interactive), and a merge check gets one slot beyond.
 */
async function startableKinds(tx: SqlExecutor, now: Timestamp, workerId: string, kinds: readonly RunKind[], workers: number): Promise<RunKind[]> {
  const rows = await tx.all(`SELECT name, resume_at FROM worker_claim_pauses WHERE name IN (${PAUSES.map(() => "?").join(", ")})`, [...PAUSES]);
  const pauses = new Map(rows.map((r) => [r.name as string, r.resume_at as string]));
  const active = (name: ClaimPauseName) => (pauses.get(name) ?? "") > now;
  // A probe pause is in effect while its next probe time is after the last answered probe.
  const probing = (p: ProbePause) => pauses.has(p) && pauses.get(p)! > (pauses.get(PROBE_PAUSES[p].answered) ?? "");
  if (active("rate_limit") || probing(MODEL_STALL) || probing(NETWORK)) return [];
  if ((await tx.all("SELECT worker_id FROM worker_pauses WHERE worker_id IN (?, ?)", [workerId, ALL_WORKERS])).length > 0) return [];
  const forge = active("forge_auth") || active("preflight_access"), github = active(GITHUB_RATE_LIMIT);
  const [row] = await tx.all("SELECT COUNT(*) AS n FROM worker_runs WHERE status = 'running' AND kind <> ?", [INTERACTIVE]);
  const used = Number(row!.n);
  return kinds.filter((k) => {
    const writer = IMPLEMENT_KINDS.includes(k);
    if ((writer && forge) || (github && (writer || k === "review"))) return false;
    return used < workers || (workers > 0 && used === workers && EXTRA_SLOT_KINDS.includes(k));
  });
}
