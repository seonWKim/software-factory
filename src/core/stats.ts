import type { StatsConfig } from "../shared/config-types.js";
import { type OwnerFigures, ownerFigures } from "./efficiency.js";
import { isHotspot } from "./hotspots.js";
import type { MergeEvaluation } from "../shared/stores/merge-evaluation.js";
import { DAY_MS } from "../shared/time.js";
import type { SourceRef, Tier, WorkItemId } from "../shared/types.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { TierRuleResult } from "../shared/policy.js";
import type { StatsRecord } from "../shared/stores/stats.js"; import { TIER_RULE_MAX_BAD, TIER_RULE_SAMPLE, bad, ruleBad, rejectedOnAudit, tierRule } from "../shared/merge-stats.js";

// Per-tier human-correction numbers and the per-tier merge record for `factory stats` (design §6 Measurement).
// Read-only: nothing here writes, and no dial or merge reads these numbers or the rule.

/** The state_changes reasons a human command writes when it is applied. A refused command writes none. */
const STATS_REASONS = { reject: "spec_rejected", retry: "retry_requested" } as const;

/** Autonomy (design §6): the share of merged factory items that merged with no person's push. */
interface AutonomyReport {
  /** Merged factory items: CLOSED with close_reason completed, not adopted. */
  merged: number;
  /** Of those, the items with a stored push verdict. */
  with_push: number;
  /** (merged − with_push) ÷ merged; null when merged is 0. */
  autonomy: number | null;
}

interface StatsRow {
  /** 1–5, or null for items with no tier (the `untiered` row). */
  tier: Tier | null;
  /** CLOSED items in this tier (merged, rejected or otherwise closed). */
  items: number;
  /** Explicit verdicts (`/verdict` comments) on those items. */
  explicit: number;
  /** Implicit verdicts (from a merge, a person's push or a revert) on those items. Not in feedback_weight. */
  implicit: number;
  /** Sum of the configured weights of every explicit verdict on those items. */
  feedback_weight: number;
  /** feedback_weight ÷ items; null when `sufficient` is false. */
  rate: number | null;
  /** items ≥ min_sample. */
  sufficient: boolean;
  /** Applied `/reject` (spec_rejected state changes) on those items. */
  reject: number;
  /** Applied `/retry` (retry_requested state changes) on those items. */
  retry: number;
  token_cost: number;
}

interface StatsReport {
  config: StatsConfig;
  /** Factory items only, one row per tier 1–5 plus untiered. */
  tiers: StatsRow[];
  /**
   * CLOSED adopted items (changes a person opened, design 2026-11-01), whatever their tier; `tier` is
   * null. Absent in reports built before it existed.
   */
  adopted?: StatsRow;
  /** Merged factory items with no person's push. Absent in reports built before it existed. */
  autonomy?: AutonomyReport;
  /** Per-tier merge record and the auto-merge rule, tiers 1–5 plus untiered. Absent in reports built before it existed. */
  merges?: TierMergeRow[];
  /** What the merges of the last 30 days took from the owner (design 06-efficiency). Absent in reports built before it existed. */
  owner?: OwnerFigures;
  /** Finished `interactive` runs (design §5, 2026-11-01), any item, and their reported tokens. Counts only, no ids. */
  interactive?: { runs: number; tokens: number };
  /** What the factory filed on itself in the last 30 days, per kind (design 07-self-improvement). Absent in reports built before it existed. */
  filings?: FilingKindRow[];
  /** Rule of Two approvals (`approve` command rows) of the last 30 days, the owner's and agent sessions' (design 10-event-outbound). Absent in reports built before it existed. */
  approvals?: { owner: number; agent: number };
}

/** The kinds of item the factory files on itself: a hot file, a recurring failure pattern, a promoted entity proposal. */
export const FILING_KINDS = ["hotspot", "failure_pattern", "proposal"] as const;
type FilingKind = (typeof FILING_KINDS)[number];

/** One kind's filings in the window: items filed, and of those, closed as completed (`done`) or as rejected. */
interface FilingKindRow {
  kind: FilingKind;
  filed: number;
  done: number;
  rejected: number;
}

/** The window of the filings block: the last 30 days. */
const FILING_WINDOW_DAYS = 30;

/**
 * The filings block: the filed patterns of every project claimed in the last 30 days (a hot file's row is `hotspot`, any
 * other `failure_pattern`; a refiled pattern counts only its latest filing, the one its row holds) and the promoted
 * proposals with a filed item decided in the window (from `since`, the store clock's). Each filed item's `close_reason` is read now: one item read per filing.
 */
async function collectFilings(store: Pick<FactoryStore, "listFiledPatternsWithin" | "listProposals" | "getWorkItemBySource">): Promise<FilingKindRow[]> {
  const { since, rows: patterns } = await store.listFiledPatternsWithin(FILING_WINDOW_DAYS * DAY_MS);
  const filed: { kind: FilingKind; ref: SourceRef }[] = [];
  for (const p of patterns) if (p.filed_ref) filed.push({ kind: isHotspot(p) ? "hotspot" : "failure_pattern", ref: p.filed_ref });
  for (const p of await store.listProposals({ state: "promoted" })) {
    if (p.filed_ref && (p.decided_at ?? p.created_at) >= since) filed.push({ kind: "proposal", ref: p.filed_ref });
  }
  const rows = new Map(FILING_KINDS.map((kind) => [kind, { kind, filed: 0, done: 0, rejected: 0 }]));
  for (const f of filed) {
    const row = rows.get(f.kind)!, item = await store.getWorkItemBySource(f.ref.type, f.ref.id);
    row.filed++;
    if (item?.stage !== "CLOSED") continue;
    if (item.close_reason === "completed") row.done++;
    if (item.close_reason === "rejected") row.rejected++;
  }
  return [...rows.values()];
}

const STATS_TIERS: readonly (Tier | null)[] = [1, 2, 3, 4, 5, null];

/** Pure: one row per tier 1–5 plus untiered, over CLOSED factory items only (adopted items are left out). */
export function aggregateStats(records: readonly StatsRecord[], config: StatsConfig): StatsRow[] {
  const factory = records.filter((r) => (r.origin ?? "factory") === "factory");
  return STATS_TIERS.map((tier) => row(tier, factory.filter((r) => r.tier === tier), config));
}

/** Pure: the `adopted` row, over CLOSED adopted items of any tier. */
function aggregateAdopted(records: readonly StatsRecord[], config: StatsConfig): StatsRow {
  return row(null, records.filter((r) => r.origin === "adopted"), config);
}

function row(tier: Tier | null, records: readonly StatsRecord[], config: StatsConfig): StatsRow {
  const closed = records.filter((r) => r.stage === "CLOSED");
  const items = closed.length;
  const feedback_weight = sum(closed.flatMap((r) => r.severities.map((s) => config.weights[s])));
  const sufficient = items >= config.min_sample;
  return {
    tier,
    items,
    explicit: sum(closed.map((r) => r.severities.length)),
    implicit: sum(closed.map((r) => r.implicit ?? 0)),
    feedback_weight,
    rate: sufficient ? feedback_weight / items : null,
    sufficient,
    reject: sum(closed.map((r) => r.reasons.filter((x) => x === STATS_REASONS.reject).length)),
    retry: sum(closed.map((r) => r.reasons.filter((x) => x === STATS_REASONS.retry).length)),
    token_cost: sum(closed.map((r) => r.token_cost)),
  };
}

/** Pure: Autonomy over merged factory items (adopted items and every other close are left out). */
export function aggregateAutonomy(records: readonly StatsRecord[]): AutonomyReport {
  const merged = records.filter((r) => (r.origin ?? "factory") === "factory" && r.stage === "CLOSED" && r.merged === true);
  const with_push = merged.filter((r) => r.pushed === true).length;
  return { merged: merged.length, with_push, autonomy: merged.length === 0 ? null : (merged.length - with_push) / merged.length };
}

/** The merge window of the per-tier figures: the last 30 days. */
const MERGE_WINDOW_DAYS = 30;

interface TierMergeRow {
  tier: Tier | null;
  /** Merges in the last 30 days. */
  merged: number;
  /** Of those, merges with a revert or a fix-forward. */
  reverted_or_fixed: number;
  /** Explicit owner verdicts (`/verdict`) other than accept on those merges. */
  not_accept: number;
  /** Of those, merges with a stored audit sample. */
  audited: number;
  /** Of the audited, merges with at least one explicit verdict (accept, changes or reject). */
  answered: number;
  /** Of the audited, merges with an explicit reject. */
  rejected: number;
  /** The tier's merges the rule read (at most 50, of any age). */
  sample: number;
  /** Of the sample, merges with a revert or a fix-forward. */
  sample_bad: number;
  /** Explicit critical verdicts on the sample. */
  sample_critical: number;
  rule: TierRuleResult;
  /** rule is `met`. */
  qualifies: boolean;
}

/** Pure: one row per tier 1–5 plus untiered from every merge (`all`) and the merges of the last 30 days (`recent`), both oldest first. */
export function aggregateTierMerges(all: readonly MergeEvaluation[], recent: readonly MergeEvaluation[]): TierMergeRow[] {
  return STATS_TIERS.map((tier) => {
    const window = recent.filter((m) => m.tier === tier);
    const sample = all.filter((m) => m.tier === tier).slice(-TIER_RULE_SAMPLE);
    const rule = tierRule(tier, sample);
    return {
      tier,
      merged: window.length,
      reverted_or_fixed: window.filter(bad).length,
      not_accept: sum(window.map((m) => m.explicit.changes + m.explicit.reject)),
      audited: window.filter((m) => m.audited).length,
      answered: window.filter((m) => m.audited && m.explicit.accept + m.explicit.changes + m.explicit.reject > 0).length,
      rejected: window.filter(rejectedOnAudit).length,
      sample: sample.length,
      sample_bad: sample.filter(ruleBad).length,
      sample_critical: sum(sample.map((m) => m.critical)),
      rule,
      qualifies: rule === "met",
    };
  });
}

/** The per-tier merge record from two read-only store reads; `factory stats` and `GET /api/v1/efficiency` both call it. */
export async function collectTierMerges(store: Pick<FactoryStore, "listMergeEvaluations">): Promise<TierMergeRow[]> {
  const all = await store.listMergeEvaluations(null);
  const recent = await store.listMergeEvaluations({ within_ms: MERGE_WINDOW_DAYS * DAY_MS });
  return aggregateTierMerges(all, recent);
}

/**
 * The owner figures of the last 30 days' merges: one merge evaluations read and one state changes read per merged
 * item. An item merged twice counts once, at its latest merge.
 */
async function collectOwnerFigures(store: Pick<FactoryStore, "listMergeEvaluations" | "listStateChanges">): Promise<OwnerFigures> {
  const latest = new Map<WorkItemId, MergeEvaluation>();
  for (const e of await store.listMergeEvaluations({ within_ms: MERGE_WINDOW_DAYS * DAY_MS })) latest.set(e.work_item_id, e);
  const merged = [];
  for (const [id, e] of latest) merged.push({ changes: await store.listStateChanges(id), reverted_or_fixed: bad(e) });
  return ownerFigures(merged);
}

/** Autonomy from one read-only store read; `factory stats` and the dashboard route both call it. */
export async function collectAutonomy(store: Pick<FactoryStore, "listStatsRecords">): Promise<AutonomyReport> {
  return aggregateAutonomy(await store.listStatsRecords([]));
}

/** The window of the Rule of Two approval counts: the last 30 days. */
const APPROVAL_WINDOW_DAYS = 30;

/** The Rule of Two approval lines of `factory stats`: the owner's and agent sessions' counts, then what they count. */
function formatApprovals(a: { owner: number; agent: number }): string[] {
  const window = `last ${APPROVAL_WINDOW_DAYS} days`;
  return [
    "",
    `Rule of Two approvals by the owner (${window}): ${a.owner}`,
    `Rule of Two approvals by agent sessions (${window}): ${a.agent}`,
    "approvals: approve commands as stored, by the agent-session marker the CLI read (self-reported); approvals stored before the marker count as the owner's.",
  ];
}

/** Reads through read-only store methods; the narrow type keeps every write method out of reach. */
export async function collectStats(
  store: Pick<FactoryStore, "listStatsRecords" | "listRunsByKind" | "listMergeEvaluations" | "listStateChanges" | "listFiledPatternsWithin" | "listProposals" | "getWorkItemBySource" | "countApprovalsByOrigin">,
  config: StatsConfig,
): Promise<StatsReport> {
  const records = await store.listStatsRecords([STATS_REASONS.reject, STATS_REASONS.retry]);
  const sessions = await store.listRunsByKind("interactive", ["succeeded", "failed"]);
  const interactive = { runs: sessions.length, tokens: sum(sessions.map((r) => r.session_tokens ?? 0)) };
  const autonomy = await collectAutonomy(store);
  const merges = await collectTierMerges(store);
  const owner = await collectOwnerFigures(store);
  const filings = await collectFilings(store);
  const { owner: byOwner, agent } = await store.countApprovalsByOrigin(APPROVAL_WINDOW_DAYS * DAY_MS);
  return { config, tiers: aggregateStats(records, config), adopted: aggregateAdopted(records, config), autonomy, merges, owner, interactive, filings, approvals: { owner: byOwner, agent } };
}

/** The one Autonomy line of `factory stats`. */
function formatAutonomy(a: AutonomyReport): string {
  if (a.autonomy === null) return "autonomy: not enough data (no merged factory items)";
  return `autonomy: ${a.autonomy.toFixed(2)} (${a.merged - a.with_push} of ${a.merged} merged factory items with no person's push)`;
}

/** The owner lines of `factory stats`, each labelled with its window; a figure with no data says so, never 0. */
function formatOwner(o: OwnerFigures): string[] {
  const window = `last ${MERGE_WINDOW_DAYS} days`;
  const value = (v: number | null, text: (n: number) => string) => (v === null ? "no data" : text(v));
  return [
    "",
    `human touches per merged item (${window}): ${value(o.touches_per_merged, (n) => `${n.toFixed(2)} (${o.asks} asks, ${o.merged} merged)`)}`,
    `median hours waiting on the owner (${window}): ${value(o.wait_hours_median, (n) => n.toFixed(1))}`,
    `revert/fix-forward rate (${window}): ${value(o.revert_rate, (n) => `${n.toFixed(2)} (${o.reverted_or_fixed} of ${o.merged} merged)`)}`,
    "asks: entries into a state waiting on the owner, recorded from 2026-11-22; the wait runs until the item's next state change.",
  ];
}

export function tierLabel(tier: Tier | null): string {
  return tier === null ? "untiered" : String(tier);
}

/** The rule column of the merge table. */
function ruleText(r: TierMergeRow): string {
  if (r.rule === "never") return "never";
  if (r.rule === "too_few") return `too few merges (${r.sample} of ${TIER_RULE_SAMPLE})`;
  return r.rule === "met" ? "met" : `not met (${r.sample_bad} reverted, fixed or rejected, ${r.sample_critical} critical)`;
}

/** Lines laid out in columns, two spaces apart. */
function columns(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(header), ...rows.map(line)];
}

/** The merge table of `factory stats`: one row per tier, then what it counts. */
function formatTierMerges(rows: readonly TierMergeRow[]): string[] {
  const table = columns(
    ["tier", "merged_30d", "reverted_or_fixed", "not_accept", "audited_30d", "answered_30d", "rejected_30d", "rule"],
    rows.map((r) => [tierLabel(r.tier), String(r.merged), String(r.reverted_or_fixed), String(r.not_accept), String(r.audited), String(r.answered), String(r.rejected), ruleText(r)]),
  );
  return [
    "",
    ...table,
    "",
    `merged_30d: merges in the last ${MERGE_WINDOW_DAYS} days; reverted_or_fixed and not_accept (explicit /verdict other than accept) count those merges; audited_30d, answered_30d (audited with an explicit verdict) and rejected_30d (audited with an explicit reject) count the audited ones.`,
    `rule: met when a tier's last ${TIER_RULE_SAMPLE} merges have at most ${TIER_RULE_MAX_BAD} reverted, fixed forward or audited and rejected and no critical /verdict; tiers 4 and 5 never. Nothing merges on it yet.`,
  ];
}

const KIND_LABEL: Record<FilingKind, string> = { hotspot: "hotspot", failure_pattern: "failure pattern", proposal: "proposal" };

/** The filings table of `factory stats`: one row per kind, then what it counts. */
function formatFilings(rows: readonly FilingKindRow[]): string[] {
  return [
    "",
    ...columns(["filed_by_factory", "filed", "done", "rejected"], rows.map((r) => [KIND_LABEL[r.kind], String(r.filed), String(r.done), String(r.rejected)])),
    "",
    `filed: items the factory filed on itself in the last ${FILING_WINDOW_DAYS} days (a refiled pattern counts its latest filing); done and rejected: those closed as completed or rejected.`,
  ];
}

/** The text table for `factory stats`. */
export function formatStatsText(report: StatsReport): string {
  const header = ["tier", "items", "explicit", "implicit", "feedback", "rate", "/reject", "/retry", "token_cost"];
  const labelled = [
    ...report.tiers.map((r) => ({ label: tierLabel(r.tier), r })),
    ...(report.adopted ? [{ label: "adopted", r: report.adopted }] : []),
  ];
  const rows = labelled.map(({ label, r }) => [
    label,
    String(r.items),
    String(r.explicit),
    String(r.implicit),
    String(r.feedback_weight),
    r.rate === null ? "not enough data" : r.rate.toFixed(2),
    String(r.reject),
    String(r.retry),
    String(r.token_cost),
  ]);
  const w = report.config.weights;
  return [
    ...columns(header, rows),
    ...(report.autonomy ? ["", formatAutonomy(report.autonomy)] : []),
    "",
    `items: CLOSED work items per tier. rate: feedback ÷ items, shown from min_sample ${report.config.min_sample} items.`,
    ...(report.adopted ? ["adopted: CLOSED changes a person opened and the factory adopted, any tier; not in the tier rows."] : []),
    "explicit: /verdict comments; implicit: verdicts read from merges, people's pushes and reverts. feedback weighs explicit verdicts only.",
    `weights: none ${w.none}, minor ${w.minor}, major ${w.major}, critical ${w.critical}.`,
    "/reject and /retry count applied commands only (spec_rejected, retry_requested); refused commands are not counted.",
    ...(report.interactive ? [`interactive sessions: ${report.interactive.runs} finished, ${report.interactive.tokens} tokens reported (factory session).`] : []),
    ...(report.merges ? formatTierMerges(report.merges) : []),
    ...(report.owner ? formatOwner(report.owner) : []),
    ...(report.filings ? formatFilings(report.filings) : []),
    ...(report.approvals ? formatApprovals(report.approvals) : []),
  ].join("\n");
}

function sum(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}
