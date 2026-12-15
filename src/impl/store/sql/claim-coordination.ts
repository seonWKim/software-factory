// The claim's coordination reads and writes (design 05-dependencies), apart from sql-factory-store.ts so the store
// stays within its line budget: what claimRun reads once for the cost check, the order rule's times and claim order
// (decided 2026-11-23: overlap holds go oldest first), and the upsert of a run's claim decision. Every call runs
// inside the claim's transaction, under the claim lock.

import type { Hold, Holder } from "../../../core/coordination.js";
import { shortRef } from "../../../shared/stores/coordination.js";
import type { SessionHold } from "../../../interfaces/factory-store.js";
import { INTERACTIVE } from "../../../shared/policy.js";
import type { ClaimDecision, RunId, RunKind, Timestamp, WorkItem, WorkItemId } from "../../../shared/types.js";
import type { Row, SqlExecutor, SqlValue } from "../../../state/index.js";
import { placeholders } from "./retention.js";
import { rowToClaimDecision, rowToWorkItem } from "./rows.js";

/**
 * The stored decision of a queued run whose named holder closed while it was `held` (design 05-dependencies,
 * 2026-11-23): no store reader returns it, and the next claim keeps its `held_since` as the hold's start.
 */
export const RELEASED = "released";

/** What claimRun reads once for the coordination check (design §5, 2026-11-03). */
export interface CoordContext {
  items: Map<string, WorkItem>;
  holders: Holder[];
  /** Recorded conflicts per project, then per path. */
  conflicts: Map<string, Map<string, number>>;
  decisions: Map<string, ClaimDecision>;
  /** Per queued run whose `held` decision was released when its holder closed: when its hold began. */
  released: Map<string, Timestamp>;
  /** Held by a dependency: an edge not yet merged, or `blocked_on: dependency`. */
  depHeld: (id: string) => boolean;
  /** Per item: when its first implement run was queued and started. */
  times: Map<string, { queued: Timestamp | null; started: Timestamp | null }>;
  /** Per queued item: its place in the claim order. */
  order: Map<string, number>;
  /** Per queued item: whether its run is held (stored, or decided earlier in this claim). */
  held: Map<string, boolean>;
}

/** The stored decisions of queued runs `runIds`, and apart the hold start of each one `released`. */
async function claimDecisionsOf(tx: SqlExecutor, runIds: readonly string[]): Promise<Pick<CoordContext, "decisions" | "released">> {
  const decisions: CoordContext["decisions"] = new Map();
  const released: CoordContext["released"] = new Map();
  for (const r of await tx.all(`SELECT * FROM controller_claim_decisions WHERE run_id IN (${placeholders(runIds.length)})`, [...runIds])) {
    if (r.decision === RELEASED) released.set(r.run_id as string, r.held_since as Timestamp);
    else decisions.set(r.run_id as string, rowToClaimDecision(r));
  }
  return { decisions, released };
}

/**
 * Closed item `id` holds nothing from this commit on (design §5, 2026-11-07): the queued runs' decisions that name it
 * go, except an approval. A `held` one is kept `released` with its `held_since` (oldest held first, 2026-11-23).
 */
export async function releaseHolder(tx: SqlExecutor, id: string): Promise<void> {
  const naming = `holder_work_item_id = ? AND approved_by IS NULL AND run_id IN (SELECT id FROM worker_runs WHERE status = 'queued')`;
  await tx.run(`UPDATE controller_claim_decisions SET decision = '${RELEASED}', held_since = COALESCE(held_since, at) WHERE decision = 'held' AND ${naming}`, [id]);
  await tx.run(`DELETE FROM controller_claim_decisions WHERE decision <> '${RELEASED}' AND ${naming}`, [id]);
}

/** The holder kind of a run an open interactive session holds (design 05-interactive-sessions, 2026-12-11). */
export const SESSION_HOLDER = "session" as const;

/** The stored session holds by run id, as the start decision wrote them at its last look (a `released` one too). */
export async function sessionHolds(tx: SqlExecutor): Promise<Map<string, ClaimDecision>> {
  const rows = await tx.all("SELECT * FROM controller_claim_decisions WHERE holder_kind = ?", [SESSION_HOLDER]);
  return new Map(rows.map((r) => [r.run_id as string, rowToClaimDecision(r)]));
}

/**
 * Each open session that holds a queued run now (the idle-session alarm, design 05-alarms): the `held` session
 * decisions of queued runs (sessionHolds), then the running interactive run of each holder item, oldest first.
 */
export async function openSessionHolds(tx: SqlExecutor): Promise<SessionHold[]> {
  const held = [...(await sessionHolds(tx))].filter(([, d]) => d.decision === "held" && d.holder_work_item_id !== null);
  if (held.length === 0) return [];
  const queued = new Set((await tx.all(`SELECT id FROM worker_runs WHERE status = 'queued' AND id IN (${placeholders(held.length)})`, held.map(([id]) => id))).map((r) => r.id as string));
  const holders = [...new Set(held.filter(([id]) => queued.has(id)).map(([, d]) => d.holder_work_item_id as string))];
  if (holders.length === 0) return [];
  const rows = await tx.all(
    `SELECT id, work_item_id, started_at FROM worker_runs WHERE status = 'running' AND kind = ? AND work_item_id IN (${placeholders(holders.length)}) ORDER BY started_at, id`,
    [INTERACTIVE, ...holders],
  );
  return rows.filter((r) => r.started_at !== null).map((r) => ({ run_id: r.id as RunId, work_item_id: r.work_item_id as WorkItemId, started_at: r.started_at as Timestamp }));
}

/**
 * The start decision's session hold on queued run `run_id` of item `it` (design 05-interactive-sessions, 2026-12-11):
 * held by the item's own open session, else by the one `hold` names (sessionHold's cost rule). Upserts the run's `held`
 * decision naming the session's item (holder_kind `session`) and returns true. Held by none: a stored session decision
 * goes, also from `coord`, so no stale status stays and coordinate starts from no hold; returns false.
 */
export async function recordSessionHold(
  tx: SqlExecutor, insertOnce: (sql: string, params: SqlValue[]) => Promise<boolean>, now: Timestamp,
  d: { run_id: RunId; it: WorkItem | null; sessions: readonly { run_id: string; item: WorkItem }[]; hold: (Hold & { run_id: string }) | null; stored: ReadonlyMap<string, ClaimDecision>; coord: CoordContext | null; threshold: number },
): Promise<boolean> {
  const { it, run_id, hold } = d, was = d.stored.get(run_id) ?? null;
  const session = it && (d.sessions.find((x) => x.item.id === it.id) ?? d.sessions.find((x) => x.run_id === hold?.run_id))?.item;
  if (it && session) {
    const ref = session.change_ref !== null ? `#${session.change_ref}` : shortRef(session.source.id, it.source.id);
    const holder: Holder = { work_item_id: session.id, project: session.project, ref, kind: SESSION_HOLDER, files: session.files_to_change ?? session.allowed_paths, fallback: false };
    await writeClaimDecision(tx, insertOnce, now, { it, runId: run_id, decision: "held", hold: { holder, shared: hold?.shared ?? [], cost: hold?.cost ?? 0 }, threshold: d.threshold, existing: was, held_since: was?.held_since ?? now });
    return true;
  }
  if (was) {
    await tx.run("DELETE FROM controller_claim_decisions WHERE run_id = ? AND holder_kind = ?", [run_id, SESSION_HOLDER]);
    d.coord?.decisions.delete(run_id);
    d.coord?.released.delete(run_id);
  }
  return false;
}

/** Per item of `ids`: when its first implement run was queued and when one first started (null: none yet). */
async function implementTimes(tx: SqlExecutor, ids: readonly string[]): Promise<CoordContext["times"]> {
  const times: CoordContext["times"] = new Map();
  if (ids.length === 0) return times;
  for (const r of await tx.all(
    `SELECT work_item_id, MIN(created_at) AS queued, MIN(started_at) AS started FROM worker_runs
     WHERE kind = 'implement' AND work_item_id IN (${placeholders(ids.length)}) GROUP BY work_item_id`,
    [...ids],
  )) {
    times.set(r.work_item_id as string, { queued: (r.queued as Timestamp | null) ?? null, started: (r.started as Timestamp | null) ?? null });
  }
  return times;
}

/**
 * Each queued item's place in the claim order (`runs` come in claim order), and whether its run is held now by its
 * stored decision (`held`, not approved): an older held run holds the newer runs it overlaps. A session hold does not
 * count (design 05-interactive-sessions, 2026-12-11): it waits for a person, so it holds back no other run.
 */
function claimOrder(runs: readonly Row[], decisions: ReadonlyMap<string, ClaimDecision>): Pick<CoordContext, "order" | "held"> {
  const order = new Map<string, number>();
  const held = new Map<string, boolean>();
  for (const [i, q] of runs.entries()) {
    const id = q.work_item_id as string;
    if (order.has(id)) continue;
    order.set(id, i);
    const d = decisions.get(q.id as string);
    held.set(id, d?.decision === "held" && d.approved_by === null && d.holder_kind !== SESSION_HOLDER);
  }
  return { order, held };
}

/** Upserts the run's claim decision; a decision equal to the stored one writes nothing. approved_by is kept. */
export async function writeClaimDecision(
  tx: SqlExecutor, insertOnce: (sql: string, params: SqlValue[]) => Promise<boolean>, now: Timestamp,
  d: { it: WorkItem; runId: RunId; decision: ClaimDecision["decision"]; hold: Hold; threshold: number; existing: ClaimDecision | null; held_since: Timestamp },
): Promise<void> {
  const { hold, existing } = d;
  const row = {
    decision: d.decision,
    holder_work_item_id: hold.holder.work_item_id,
    holder_ref: hold.holder.ref,
    holder_kind: hold.holder.kind,
    shared: JSON.stringify(hold.shared),
    cost: hold.cost,
    threshold: d.threshold,
    fallback: hold.holder.fallback ? 1 : 0,
    held_since: d.held_since,
  };
  if (
    existing && existing.decision === row.decision && existing.holder_work_item_id === row.holder_work_item_id &&
    existing.holder_ref === row.holder_ref && existing.holder_kind === row.holder_kind &&
    JSON.stringify(existing.shared) === row.shared && existing.cost === row.cost && existing.threshold === row.threshold &&
    (existing.fallback ? 1 : 0) === row.fallback && existing.held_since === row.held_since
  ) {
    return;
  }
  const values = [
    row.decision, row.holder_work_item_id, row.holder_ref, row.holder_kind, row.shared, row.cost, row.threshold, row.fallback, row.held_since,
  ];
  const updated = await tx.run(
    `UPDATE controller_claim_decisions SET decision = ?, holder_work_item_id = ?, holder_ref = ?, holder_kind = ?, shared = ?, cost = ?,
       threshold = ?, fallback = ?, held_since = ?, at = ? WHERE run_id = ?`,
    [...values, now, d.runId],
  );
  if (updated === 0) {
    await insertOnce(
      `INSERT INTO controller_claim_decisions (run_id, work_item_id, decision, holder_work_item_id, holder_ref, holder_kind, shared, cost,
         threshold, fallback, held_since, approved_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [d.runId, d.it.id, ...values, now],
    );
  }
}

/**
 * claimRun's kind rank (design §5 Coordination, 2026-11-25): a restart the owner asked for, then merge check, then resolve, to move changes to merge; then
 * review, the short control runs that gate a person, a merge or the next phase (screenshot, judge), and triage; then the branch writers, implement last;
 * improve and routine after all.
 */
const CLAIM_ORDER: readonly RunKind[] = ["restart", "merge-check", "resolve", "review", "screenshot", "judge", "triage", "update", "implement"];
/**
 * The dependents key over `worker_runs r` (design §5 Coordination, 2026-12-05): 0 when an open item (stage not CLOSED)
 * has a stored dependency edge to the run's item's source id, else 1. Only the order reads it; the overlap guard does not.
 */
const DEPENDENTS_KEY = `CASE WHEN EXISTS (SELECT 1 FROM controller_work_items b
  JOIN controller_dependency_edges e ON e.depends_on = b.source_id
  JOIN controller_work_items d ON d.id = e.work_item_id
  WHERE b.id = r.work_item_id AND d.stage <> 'CLOSED') THEN 0 ELSE 1 END`;
/**
 * claimRun's order over `worker_runs r` (design §5 Coordination, 2026-12-05): Run next first, the latest first; then
 * runs of items other open items depend on (DEPENDENTS_KEY); then CLAIM_ORDER; then created_at, then insertion order.
 */
export function claimOrderSql(seq: string): { sql: string; params: string[] } {
  const rank = CLAIM_ORDER.map((_, i) => `WHEN ? THEN ${i}`).join(" ");
  return {
    sql: `CASE WHEN r.run_next_seq IS NULL THEN 1 ELSE 0 END, r.run_next_seq DESC, ${DEPENDENTS_KEY}, CASE r.kind ${rank} ELSE ${CLAIM_ORDER.length} END, r.created_at, r.${seq}`,
    params: [...CLAIM_ORDER],
  };
}

/**
 * What the start decision needs for coordination (claimRun and the run scheduler): the queued implement runs' items,
 * the items with an implement-type run running (`busy`), every open PR's item, the queued items' dependency edges
 * (with the state of the work item each points to), recorded conflicts (`conflictsOf`, inside the window) and the
 * stored claim decisions.
 */
export async function coordinationContext(
  tx: SqlExecutor, queued: readonly Row[], busy: ReadonlySet<string>,
  conflictsOf: (projects: readonly string[]) => Promise<CoordContext["conflicts"]>,
): Promise<CoordContext> {
  const runs = queued.filter((q) => q.kind === "implement");
  const ids = [...new Set([...runs.map((q) => q.work_item_id as string), ...busy])];
  const items = new Map<string, WorkItem>();
  for (const r of await tx.all(`SELECT * FROM controller_work_items WHERE id IN (${placeholders(ids.length)})`, ids)) {
    items.set(r.id as string, rowToWorkItem(r));
  }
  const openPrs = (await tx.all(`SELECT * FROM controller_work_items WHERE change_ref IS NOT NULL AND stage <> 'CLOSED'`)).map(rowToWorkItem);
  for (const it of openPrs) items.set(it.id, it);
  const queuedIds = [...new Set(runs.map((q) => q.work_item_id as string))];
  const edges = await tx.all(
    `SELECT e.work_item_id, e.state, w.stage, w.close_reason, w.merge_sha FROM controller_dependency_edges e
     LEFT JOIN controller_work_items w ON w.source_type = 'github_issue' AND w.source_id = e.depends_on
     WHERE e.work_item_id IN (${placeholders(queuedIds.length)})`,
    queuedIds,
  );
  const unmet = new Set<string>();
  for (const e of edges) {
    const merged = e.state === "merged" || (e.stage === "CLOSED" && e.close_reason === "completed" && e.merge_sha !== null);
    if (!merged) unmet.add(e.work_item_id as string);
  }
  const conflicts = await conflictsOf([...new Set([...items.values()].map((it) => it.project))]);
  const runIds = runs.map((q) => q.id as string);
  const { decisions, released } = await claimDecisionsOf(tx, runIds);
  const depHeld = (id: string) => unmet.has(id) || items.get(id)?.blocked_on === "dependency";
  const times = await implementTimes(tx, [...items.keys()]);
  // Holders: running items, open PRs, then other claimable queued implement runs of items with no PR.
  const holders: Holder[] = [];
  const ref = (it: WorkItem, self: string) => (it.change_ref !== null ? `#${it.change_ref}` : shortRef(it.source.id, self));
  const holderOf = (it: WorkItem, kind: Holder["kind"]): Holder => ({
    work_item_id: it.id,
    project: it.project,
    ref: ref(it, it.source.id),
    kind,
    files: it.pr_files ?? (it.change_ref === null ? it.files_to_change : null) ?? it.allowed_paths,
    fallback: kind === "pr" && it.pr_files === null,
    ...(kind === "waiting" ? {} : { queued: times.get(it.id)?.queued ?? null, started: times.get(it.id)?.started ?? null }),
  });
  for (const id of busy) {
    const it = items.get(id);
    if (it) holders.push(holderOf(it, "running"));
  }
  for (const it of openPrs) if (!busy.has(it.id)) holders.push(holderOf(it, "pr"));
  for (const id of queuedIds) {
    const it = items.get(id);
    if (it && it.change_ref === null && !busy.has(id) && !depHeld(id)) holders.push(holderOf(it, "waiting"));
  }
  return { items, holders, conflicts, decisions, released, depHeld, times, ...claimOrder(runs, decisions) };
}
