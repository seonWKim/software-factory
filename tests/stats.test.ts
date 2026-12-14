import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { STATS_MIN_SAMPLE_DEFAULT, statsConfig } from "../src/config-values.js";
import { buildStatsStore } from "../src/compose.js";
import { loadConfig } from "../src/load-config.js";
import type { StatsConfig } from "../src/shared/config-types.js";
import { noVerdicts } from "../src/core/merge-evaluation.js";
import { type MergeEvaluation } from "../src/shared/stores/merge-evaluation.js";
import { aggregateAutonomy, aggregateStats, aggregateTierMerges, collectAutonomy, collectStats, collectTierMerges, formatStatsText } from "../src/core/stats.js"; import { droppedBack, tierRule } from "../src/shared/merge-stats.js";
import { type StatsRecord } from "../src/shared/stores/stats.js";
import type { Tier, Timestamp, UserId, VerdictSeverity, WorkItemId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { HOTSPOT } from "../src/core/hotspots.js";
import { FILING_KINDS } from "../src/core/stats.js";
import { OTHER_PROJECT_KEY, PROJECT_KEY, human, issue, newStore, system } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

const WEIGHTS = { none: 0, minor: 1, major: 3, critical: 10 };
const REPO_ROOT = join(import.meta.dirname, "..");

type Store = FactoryStore;

interface Seed {
  n: number;
  tier: Tier | null;
  closed: boolean;
  token_cost: number;
  reasons?: string[];
  severities?: VerdictSeverity[];
  /** How many implicit verdicts, each on its own PR head, after the explicit ones. */
  implicit?: number;
  /** How the item closes when `closed`; default completed (merged). */
  close_reason?: "completed" | "rejected";
}

/** One item: tier and token_cost set, then the given reasons as state changes, then verdicts, then closed. */
async function seed(store: Store, s: Seed): Promise<WorkItemId> {
  const { item } = await store.createWorkItem({ ...issue(s.n), title: `Title of ${s.n}` }, system);
  let version = item.version;
  const step = async (reason: string, patch: Parameters<Store["transition"]>[0]["patch"], actor = system) => {
    const r = await store.transition({ id: item.id, expected_version: version, patch, actor, reason });
    if (!r.ok) throw new Error(r.reason);
    version = r.item.version;
  };
  await step("triaged", { stage: "READY", tier: s.tier, token_cost: s.token_cost });
  for (const reason of s.reasons ?? []) await step(reason, {}, human);
  for (const [i, severity] of (s.severities ?? []).entries()) {
    const r = await store.recordVerdict({
      id: item.id, expected_version: version, actor: { kind: "user", id: "github:7" as UserId },
      verdict: severity === "none" ? "accept" : "changes", severity, reason: "x", comment_id: `c${s.n}-${i}`, target: "pr",
      implicit: false, pr_head: null,
    });
    if (!r.ok) throw new Error(r.reason);
    version = r.item.version;
  }
  for (let i = 0; i < (s.implicit ?? 0); i++) {
    const r = await store.recordVerdict({
      id: item.id, expected_version: version, actor: { kind: "user", id: "github:7" as UserId },
      verdict: "changes", severity: "critical", reason: "a person pushed", comment_id: `implicit:${s.n}-${i}`, target: "pr",
      implicit: true, pr_head: `h${s.n}-${i}`,
    });
    if (!r.ok) throw new Error(r.reason);
    version = r.item.version;
  }
  if (s.closed) await step("closed", { stage: "CLOSED", close_reason: s.close_reason ?? "completed" });
  return item.id;
}

/**
 * tier 1: two closed (weights 1+3 and 10, one /retry, one /reject, tokens 100+50, two implicit verdicts that
 *         weigh nothing) and one open item that must not count (critical verdict, /retry, 999 tokens, one implicit).
 * tier 3: one closed (verdict none, two /retry, a floor_rejected that is not a spec_rejected, 30 tokens).
 * untiered: two closed (one /reject with no verdict; one minor verdict, 5 tokens).
 * tiers 2, 4, 5: nothing.
 */
async function seedAll(store: Store): Promise<void> {
  await seed(store, { n: 1, tier: 1, closed: true, token_cost: 100, reasons: ["retry_requested"], severities: ["minor", "major"], implicit: 1 });
  await seed(store, { n: 2, tier: 1, closed: true, token_cost: 50, reasons: ["spec_rejected"], severities: ["critical"], implicit: 1 });
  await seed(store, { n: 3, tier: 1, closed: false, token_cost: 999, reasons: ["retry_requested"], severities: ["critical"], implicit: 1 });
  await seed(store, {
    n: 4, tier: 3, closed: true, token_cost: 30,
    reasons: ["retry_requested", "retry_requested", "floor_rejected", "spec_approved"], severities: ["none"],
  });
  await seed(store, { n: 5, tier: null, closed: true, token_cost: 0, reasons: ["spec_rejected"] });
  await seed(store, { n: 6, tier: null, closed: true, token_cost: 5, severities: ["minor"] });
}

const empty = (tier: Tier | null) => ({ tier, items: 0, explicit: 0, implicit: 0, feedback_weight: 0, rate: null, sufficient: false, reject: 0, retry: 0, token_cost: 0 });

describe("factory stats", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };

  it("reports every number for each tier from a seeded store", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const report = await collectStats(store, config);
    expect(report.config).toEqual(config);
    expect(report.tiers).toEqual([
      { tier: 1, items: 2, explicit: 3, implicit: 2, feedback_weight: 14, rate: 7, sufficient: true, reject: 1, retry: 1, token_cost: 150 },
      empty(2),
      { tier: 3, items: 1, explicit: 1, implicit: 0, feedback_weight: 0, rate: null, sufficient: false, reject: 0, retry: 2, token_cost: 30 },
      empty(4),
      empty(5),
      { tier: null, items: 2, explicit: 1, implicit: 0, feedback_weight: 1, rate: 0.5, sufficient: true, reject: 1, retry: 0, token_cost: 5 },
    ]);
  });

  it("text output: one row per tier plus untiered, not enough data under min_sample, counts still shown", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const text = formatStatsText(await collectStats(store, config));
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^tier\s+items\s+explicit\s+implicit\s+feedback\s+rate\s+\/reject\s+\/retry\s+token_cost$/);
    expect(lines.slice(1, 7).map((l) => l.split(/\s{2,}/))).toEqual([
      ["1", "2", "3", "2", "14", "7.00", "1", "1", "150"],
      ["2", "0", "0", "0", "0", "not enough data", "0", "0", "0"],
      ["3", "1", "1", "0", "0", "not enough data", "0", "2", "30"],
      ["4", "0", "0", "0", "0", "not enough data", "0", "0", "0"],
      ["5", "0", "0", "0", "0", "not enough data", "0", "0", "0"],
      ["untiered", "2", "1", "0", "1", "0.50", "1", "0", "5"],
    ]);
    expect(text).toContain("feedback weighs explicit verdicts only");
    expect(text).toContain("min_sample 2");
    expect(text).toContain("weights: none 0, minor 1, major 3, critical 10");
    expect(text).toMatch(/refused commands are not counted/);
  });

  it("--json: the same numbers plus the config, parseable, with no display names or ids", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const report = await collectStats(store, config);
    const json = JSON.stringify(report, null, 2);
    expect(JSON.parse(json)).toEqual(report);
    expect(JSON.parse(json).tiers[2]).toMatchObject({ tier: 3, rate: null, sufficient: false });
    expect(json).not.toMatch(/Title of|github:|wi_|problem/);
  });

  it("min_sample boundary: min_sample - 1 items show not enough data, min_sample items show the rate", () => {
    const cfg: StatsConfig = { weights: WEIGHTS, min_sample: 10 };
    const record = (i: number): StatsRecord => ({
      id: `wi_${i}` as WorkItemId, tier: 2, stage: "CLOSED", token_cost: 1, reasons: [], severities: ["major"],
    });
    const rows = (n: number) => aggregateStats(Array.from({ length: n }, (_, i) => record(i)), cfg);

    const under = rows(9)[1]!;
    expect(under).toEqual({ tier: 2, items: 9, explicit: 9, implicit: 0, feedback_weight: 27, rate: null, sufficient: false, reject: 0, retry: 0, token_cost: 9 });
    expect(formatStatsText({ config: cfg, tiers: rows(9) }).split("\n")[2]).toMatch(/^2\s+9\s+9\s+0\s+27\s+not enough data\s+0\s+0\s+9$/);

    const at = rows(10)[1]!;
    expect(at).toEqual({ tier: 2, items: 10, explicit: 10, implicit: 0, feedback_weight: 30, rate: 3, sufficient: true, reject: 0, retry: 0, token_cost: 10 });
    expect(formatStatsText({ config: cfg, tiers: rows(10) }).split("\n")[2]).toMatch(/^2\s+10\s+10\s+0\s+30\s+3\.00\s+0\s+0\s+10$/);
  });

  it("adopted items get their own `adopted` row (CLOSED ones only); factory items keep their tier rows", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const adopt = async (n: number, close: boolean, token_cost: number) => {
      const { item } = await store.createWorkItem({
        ...issue(n),
        adopted: { change_ref: String(n), head_branch: "feature/x", head_sha: "h", allowed_paths: ["a"], tier: 1 },
      }, human);
      if (!close) return;
      const r = await store.transition({
        id: item.id, expected_version: 1, actor: system, reason: "pr_merged",
        patch: { stage: "CLOSED", close_reason: "completed", token_cost },
      });
      if (!r.ok) throw new Error(r.reason);
    };
    await adopt(70, true, 7);
    await adopt(71, true, 3);
    await adopt(72, false, 0);

    const report = await collectStats(store, config);
    // Tier 1 is unchanged by the two closed tier-1 adopted items.
    expect(report.tiers[0]).toEqual({ tier: 1, items: 2, explicit: 3, implicit: 2, feedback_weight: 14, rate: 7, sufficient: true, reject: 1, retry: 1, token_cost: 150 });
    expect(report.adopted).toEqual({ tier: null, items: 2, explicit: 0, implicit: 0, feedback_weight: 0, rate: 0, sufficient: true, reject: 0, retry: 0, token_cost: 10 });
    const lines = formatStatsText(report).split("\n");
    expect(lines.slice(1, 8).map((l) => l.split(/\s{2,}/)[0])).toEqual(["1", "2", "3", "4", "5", "untiered", "adopted"]);
    expect(lines[7]!.split(/\s{2,}/)).toEqual(["adopted", "2", "0", "0", "0", "0.00", "0", "0", "10"]);
  });

  it("an empty store: six zero rows, no rate", async () => {
    const { store } = await newStore();
    const report = await collectStats(store, { weights: WEIGHTS, min_sample: 1 });
    expect(report.tiers).toEqual([empty(1), empty(2), empty(3), empty(4), empty(5), empty(null)]);
    expect(formatStatsText(report)).toContain("untiered");
  });

  it("weights come from config, not the command", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const report = await collectStats(store, { weights: { none: 1, minor: 0, major: 0, critical: 0 }, min_sample: 1 });
    expect(report.tiers.map((r) => r.feedback_weight)).toEqual([0, 0, 1, 0, 0, 0]);
  });

  it("writes nothing: work items and state_changes are unchanged, and no write method is called", async () => {
    const { store } = await newStore();
    await seedAll(store);
    const snapshot = async () => {
      const items = await store.listWorkItems(1000);
      return { items, changes: await Promise.all(items.map((i) => store.listStateChanges(i.id))) };
    };
    const before = await snapshot();
    const calls: string[] = [];
    const spy = new Proxy(store, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    await collectStats(spy, config);
    await collectAutonomy(spy);
    expect(new Set(calls)).toEqual(new Set(["listStatsRecords", "listRunsByKind", "listMergeEvaluations", "listFiledPatternsWithin", "listProposals", "countApprovalsByOrigin"]));
    expect(await snapshot()).toEqual(before);
  });
});

describe("factory stats: Autonomy (design §6)", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };

  it("the share of merged factory items with no push verdict, the same as a hand count, in text and in --json", async () => {
    const { store } = await newStore();
    // Hand count: items 1, 2, 4, 6 are merged factory items (5 merged too); 1 and 2 have a push verdict.
    await seedAll(store);
    // Not counted: an open item with a push, a rejected item with a push, a rejected item without one.
    await seed(store, { n: 30, tier: 2, closed: false, token_cost: 0, implicit: 1 });
    await seed(store, { n: 31, tier: 2, closed: true, close_reason: "rejected", token_cost: 0, implicit: 1 });
    await seed(store, { n: 32, tier: 2, closed: true, close_reason: "rejected", token_cost: 0 });
    // An adopted merged item: not a factory item.
    const { item } = await store.createWorkItem({
      ...issue(33),
      adopted: { change_ref: "33", head_branch: "feature/x", head_sha: "h", allowed_paths: ["a"], tier: 1 },
    }, human);
    const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "pr_merged", patch: { stage: "CLOSED", close_reason: "completed" } });
    if (!r.ok) throw new Error(r.reason);

    const merged = 5; // items 1, 2, 4, 5, 6
    const with_push = 2; // items 1 and 2
    const report = await collectStats(store, config);
    expect(report.autonomy).toEqual({ merged, with_push, autonomy: (merged - with_push) / merged });
    expect(JSON.parse(JSON.stringify(report)).autonomy).toEqual({ merged: 5, with_push: 2, autonomy: 0.6 });
    expect(await collectAutonomy(store)).toEqual(report.autonomy);
    const lines = formatStatsText(report).split("\n");
    const table = lines.findIndex((l) => l.startsWith("untiered"));
    const at = lines.findIndex((l) => l.startsWith("autonomy:"));
    expect(at).toBeGreaterThan(table);
    expect(lines.filter((l) => l.startsWith("autonomy:"))).toEqual(["autonomy: 0.60 (3 of 5 merged factory items with no person's push)"]);
  });

  it("zero merged factory items: autonomy is null in --json and `not enough data` in text", async () => {
    const { store } = await newStore();
    await seed(store, { n: 1, tier: 1, closed: false, token_cost: 0, implicit: 1 });
    await seed(store, { n: 2, tier: 1, closed: true, close_reason: "rejected", token_cost: 0 });
    const report = await collectStats(store, config);
    expect(JSON.parse(JSON.stringify(report)).autonomy).toEqual({ merged: 0, with_push: 0, autonomy: null });
    expect(formatStatsText(report).split("\n").filter((l) => l.startsWith("autonomy:"))).toEqual(["autonomy: not enough data (no merged factory items)"]);
    expect(aggregateAutonomy([])).toEqual({ merged: 0, with_push: 0, autonomy: null });
  });

  it("aggregateAutonomy counts only CLOSED, merged, factory records", () => {
    const rec = (i: number, over: Partial<StatsRecord>, merged = true): StatsRecord => ({
      id: `wi_${i}` as WorkItemId, tier: 1, stage: "CLOSED", token_cost: 0, reasons: [], severities: [], ...(merged ? { merged } : {}), ...over,
    });
    expect(aggregateAutonomy([
      rec(1, { pushed: true }),
      rec(2, {}),
      rec(3, { origin: "adopted" }),
      rec(4, { merged: false, pushed: true }),
      rec(5, { stage: "READY", pushed: true }),
      rec(6, {}, false),
    ])).toEqual({ merged: 2, with_push: 1, autonomy: 0.5 });
  });
});

describe("factory stats: interactive sessions (design §5, 2026-11-01)", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };
  const person = { kind: "user" as const, id: "github:1" as UserId };

  /** One session on a new item, its tokens reported, then ended `end` (or left open with null). */
  async function session(store: Store, n: number, tokens: number, end: "succeeded" | "failed" | null) {
    const { item } = await store.createWorkItem(issue(n), system);
    const patch = { stage: "RUNNING" as const, allowed_paths: [`src/${n}/`] };
    const r = await store.startSession({ id: item.id, expected_version: 1, actor: person, patch, reason: "session_started", detail: {}, owner: "session:h:1", lease_ms: 60_000, transcript_url: null });
    if (!r.ok) throw new Error(r.reason);
    await store.updateSession(r.run.id, 1, { tokens });
    if (end === "succeeded") await store.completeRun(r.run.id, 1, { status: "succeeded", summary: "", data: { pr_number: n } });
    if (end === "failed") await store.completeRun(r.run.id, 1, { status: "failed", error_code: "abandoned", detail: "", infra: false });
  }

  it("counts finished interactive runs and their tokens, in text and in --json, and stays read-only", async () => {
    const { store } = await newStore();
    await seedAll(store);
    await session(store, 20, 300, "succeeded");
    await session(store, 21, 50, "failed");
    await session(store, 22, 999, null); // still open: not counted
    const before = JSON.stringify(await store.listWorkItems(1000));
    const report = await collectStats(store, config);
    expect(formatStatsText(report)).toContain("interactive sessions: 2 finished, 350 tokens reported");
    const json = JSON.stringify(report);
    expect(JSON.parse(json).interactive).toEqual({ runs: 2, tokens: 350 });
    expect(json).not.toMatch(/github:|wi_|run_/);
    expect(report.tiers[0]).toMatchObject({ tier: 1, items: 2, token_cost: 150 }); // the tier rows are unchanged by sessions
    expect(JSON.stringify(await store.listWorkItems(1000))).toBe(before);
    expect((await collectStats((await newStore()).store, config)).interactive).toEqual({ runs: 0, tokens: 0 });
  });
});

describe("factory stats: per-tier merge record and rule (design 06-measurement)", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };
  let n = 0;
  /** One merge evaluation of `tier`, clean unless `over` says otherwise. */
  const ev = (tier: Tier | null, over: Partial<MergeEvaluation> = {}): MergeEvaluation => ({
    work_item_id: `wi_${++n}` as WorkItemId, project: "p", merge_sha: `s${n}`, tier, merged_by: "system:merge", merged_at: "2026-11-01T00:00:00.000Z" as Timestamp,
    token_cost: 0, title: null, reverted: 0, fixed_forward: 0, verdicts: noVerdicts(), explicit: noVerdicts(), critical: 0, audited: false, ...over,
  });
  const clean = (count: number, tier: Tier | null = 1) => Array.from({ length: count }, () => ev(tier));

  it("the rule: 50 merges with at most 1 reverted or fixed forward and no critical verdict qualify", () => {
    expect(tierRule(1, clean(50))).toBe("met");
    expect(tierRule(1, [...clean(49), ev(1, { reverted: 1 })])).toBe("met");
    expect(tierRule(2, [...clean(48), ev(2, { reverted: 1 }), ev(2, { fixed_forward: 2 })])).toBe("not_met");
    expect(tierRule(3, [...clean(49), ev(3, { critical: 1 })])).toBe("not_met");
    expect(tierRule(null, clean(50, null))).toBe("met");
  });

  it("the rule counts an audited explicit reject as bad; a changes verdict, or a reject on an unaudited merge, does not", () => {
    const reject = { ...noVerdicts(), reject: 1 };
    const changes = { ...noVerdicts(), changes: 1 };
    expect(tierRule(1, [...clean(49), ev(1, { audited: true, explicit: reject })])).toBe("met");
    expect(tierRule(1, [...clean(47), ev(1, { audited: true, explicit: reject }), ev(1, { audited: true, explicit: reject }), ev(1)])).toBe("not_met");
    expect(tierRule(1, [...clean(47), ev(1, { audited: true, explicit: changes }), ev(1, { audited: true, explicit: changes }), ev(1, { explicit: reject })])).toBe("met");
    expect(tierRule(1, [...clean(47), ev(1, { audited: true, explicit: reject }), ev(1, { reverted: 1 }), ev(1, { fixed_forward: 1 })])).toBe("not_met");
  });

  it("aggregateTierMerges counts audited, answered and rejected merges", () => {
    const e = (o: Partial<MergeEvaluation>) => ev(1, o);
    const rows = aggregateTierMerges([], [
      e({ audited: true, explicit: { ...noVerdicts(), accept: 1 } }), e({ audited: true, explicit: { ...noVerdicts(), reject: 1 } }),
      e({ audited: true }), e({ explicit: { ...noVerdicts(), reject: 1 } }),
    ]);
    expect(rows.find((r) => r.tier === 1)).toMatchObject({ merged: 4, audited: 3, answered: 2, rejected: 1 });
  });

  it("the rule reads only the last 50 merges: an older revert or critical verdict no longer counts", () => {
    const old = [ev(1, { reverted: 1 }), ev(1, { fixed_forward: 1 }), ev(1, { critical: 1 })];
    expect(tierRule(1, [...old, ...clean(50)])).toBe("met");
    expect(tierRule(1, [...clean(50), ...old])).toBe("not_met");
  });

  it("the drop-back: 2 reverted or fixed-forward merges among the last 20 drop a tier back, 1 does not, older ones are not read", () => {
    expect(droppedBack([...clean(19), ev(1, { reverted: 1 })])).toBe(false);
    expect(droppedBack([...clean(18), ev(1, { reverted: 1 }), ev(1, { fixed_forward: 1 })])).toBe(true);
    expect(droppedBack([ev(1, { reverted: 1 }), ...clean(10), ev(1, { fixed_forward: 1 })])).toBe(true); // fewer than 20 merges
    expect(droppedBack([ev(1, { reverted: 1 }), ev(1, { reverted: 1 }), ...clean(20)])).toBe(false);
    expect(droppedBack([ev(1, { reverted: 1 }), ...clean(19), ev(1, { reverted: 1 })])).toBe(false); // the first is the 21st from the end
  });

  it("fewer than 50 merges never qualify, however clean", () => {
    expect(tierRule(1, clean(49))).toBe("too_few");
    expect(tierRule(1, [])).toBe("too_few");
  });

  it("tiers 4 and 5 show never and never qualify, even with a clean record", () => {
    expect(tierRule(4, clean(60, 4))).toBe("never");
    expect(tierRule(5, clean(60, 5))).toBe("never");
    const rows = aggregateTierMerges([...clean(60, 4), ...clean(60, 5)], []);
    expect(rows.filter((r) => r.tier === 4 || r.tier === 5).map((r) => [r.rule, r.qualifies])).toEqual([["never", false], ["never", false]]);
  });

  it("per tier: merges in the window, reverted or fixed forward, explicit verdicts other than accept, and the rule", () => {
    const recent = [
      ev(2, { reverted: 1, explicit: { ...noVerdicts(), changes: 2, accept: 3 } }),
      ev(2, { fixed_forward: 1, reverted: 1, explicit: { ...noVerdicts(), reject: 1 }, verdicts: { ...noVerdicts(), changes: 5 } }),
      ev(2),
      ev(null, { explicit: { ...noVerdicts(), accept: 1 } }),
    ];
    const rows = aggregateTierMerges([...clean(50, 2), ...recent], recent);
    expect(rows.map((r) => r.tier)).toEqual([1, 2, 3, 4, 5, null]);
    expect(rows.find((r) => r.tier === 2)).toEqual({
      tier: 2, merged: 3, reverted_or_fixed: 2, not_accept: 3, audited: 0, answered: 0, rejected: 0, sample: 50, sample_bad: 2, sample_critical: 0, rule: "not_met", qualifies: false,
    });
    expect(rows.find((r) => r.tier === null)).toMatchObject({ merged: 1, reverted_or_fixed: 0, not_accept: 0, sample: 1, rule: "too_few", qualifies: false });
    expect(rows.find((r) => r.tier === 1)).toMatchObject({ merged: 0, sample: 0, rule: "too_few", qualifies: false });
  });

  /** Merges one new item of `tier` through the store's own transition. */
  async function merge(store: Store, i: number, tier: Tier | null) {
    const { item } = await store.createWorkItem(issue(i), system);
    const r = await store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "pr_merged",
      patch: { stage: "CLOSED", close_reason: "completed", merge_sha: `sha${i}`, tier, blocked_on: "none", blocked_reason: null },
    });
    if (!r.ok) throw new Error(r.reason);
    return r.item;
  }

  it("counts a merge with a reverted row or a fixed_forward row in reverted_or_fixed", async () => {
    const { store } = await newStore(new FakeClock("2026-10-01T00:00:00.000Z"));
    const reverted = await merge(store, 300, 2);
    const fixed = await merge(store, 301, 2);
    await merge(store, 302, 2);
    await store.transition({ id: reverted.id, expected_version: reverted.version, patch: {}, actor: system, reason: "reverted", detail: { reverting_commit: "r1" } });
    await store.transition({ id: fixed.id, expected_version: fixed.version, patch: {}, actor: system, reason: "fixed_forward", detail: { fix_work_item_id: "wi_f1" } });
    expect((await collectTierMerges(store)).find((r) => r.tier === 2)).toMatchObject({ merged: 3, reverted_or_fixed: 2 });
  });

  it("factory stats shows the record in text and --json, from the store, counting only the last 30 days as merged", async () => {
    const clock = new FakeClock("2026-10-01T00:00:00.000Z");
    const { store } = await newStore(clock);
    for (let i = 0; i < 50; i++) await merge(store, 100 + i, 1); // old: in the rule sample, not in the 30 days
    clock.advance(40 * 86_400_000);
    const reverted = await merge(store, 200, 1);
    await store.transition({ id: reverted.id, expected_version: reverted.version, patch: {}, actor: system, reason: "reverted" });
    const checked = await merge(store, 201, 3);
    const v = await store.recordVerdict({
      id: checked.id, expected_version: checked.version, actor: human, verdict: "changes", severity: "critical", reason: "x",
      comment_id: "c-201", target: "pr", implicit: false, pr_head: null,
    });
    if (!v.ok) throw new Error(v.reason);

    const report = await collectStats(store, config);
    expect(report.merges).toEqual(await collectTierMerges(store));
    expect(report.merges!.find((r) => r.tier === 1)).toEqual({
      tier: 1, merged: 1, reverted_or_fixed: 1, not_accept: 0, audited: 0, answered: 0, rejected: 0, sample: 50, sample_bad: 1, sample_critical: 0, rule: "met", qualifies: true,
    });
    expect(report.merges!.find((r) => r.tier === 3)).toMatchObject({ merged: 1, not_accept: 1, sample_critical: 1, rule: "too_few", qualifies: false });
    expect(JSON.parse(JSON.stringify(report)).merges).toEqual(report.merges);

    const lines = formatStatsText(report).split("\n");
    const head = lines.findIndex((l) => /^tier\s+merged_30d\s+reverted_or_fixed\s+not_accept\s+audited_30d\s+answered_30d\s+rejected_30d\s+rule$/.test(l));
    expect(head).toBeGreaterThan(0);
    expect(lines.slice(head + 1, head + 7).map((l) => l.split(/\s{2,}/))).toEqual([
      ["1", "1", "1", "0", "0", "0", "0", "met"],
      ["2", "0", "0", "0", "0", "0", "0", "too few merges (0 of 50)"],
      ["3", "1", "0", "1", "0", "0", "0", "too few merges (1 of 50)"],
      ["4", "0", "0", "0", "0", "0", "0", "never"],
      ["5", "0", "0", "0", "0", "0", "0", "never"],
      ["untiered", "0", "0", "0", "0", "0", "0", "too few merges (0 of 50)"],
    ]);
  });
});

describe("factory stats: what merges took from the owner (design 06-efficiency)", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };
  const HOUR = 3_600_000;

  it("human touches per merged item, median hours waiting on the owner and the revert/fix-forward rate, each labelled with its window", async () => {
    const clock = new FakeClock("2026-11-01T00:00:00.000Z");
    const { store } = await newStore(clock);
    const { item } = await store.createWorkItem(issue(1), system);
    const asked = await store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "spec_pending",
      patch: { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" }, detail: { ask_reason: "spec_pending", ask_tier: 1 },
    });
    if (!asked.ok) throw new Error(asked.reason);
    clock.advance(3 * HOUR);
    const approved = await store.transition({ id: item.id, expected_version: asked.item.version, actor: human, reason: "spec_approved", patch: { stage: "RUNNING", blocked_on: "none", blocked_reason: null } });
    if (!approved.ok) throw new Error(approved.reason);
    const merged = await store.transition({ id: item.id, expected_version: approved.item.version, actor: system, reason: "pr_merged", patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "sha1" } });
    if (!merged.ok) throw new Error(merged.reason);
    const { item: other } = await store.createWorkItem(issue(2), system);
    const m2 = await store.transition({ id: other.id, expected_version: other.version, actor: system, reason: "pr_merged", patch: { stage: "CLOSED", close_reason: "completed", merge_sha: "sha2" } });
    if (!m2.ok) throw new Error(m2.reason);
    await store.transition({ id: other.id, expected_version: m2.item.version, patch: {}, actor: system, reason: "reverted" });

    const report = await collectStats(store, config);
    expect(report.owner).toEqual({ merged: 2, asks: 1, touches_per_merged: 0.5, wait_hours_median: 3, revert_rate: 0.5, reverted_or_fixed: 1 });
    const lines = formatStatsText(report).split("\n");
    expect(lines).toContain("human touches per merged item (last 30 days): 0.50 (1 asks, 2 merged)");
    expect(lines).toContain("median hours waiting on the owner (last 30 days): 3.0");
    expect(lines).toContain("revert/fix-forward rate (last 30 days): 0.50 (1 of 2 merged)");
  });

  it("a window with no asks shows no data, never 0", async () => {
    const { store } = await newStore();
    const report = await collectStats(store, config);
    const text = formatStatsText(report);
    expect(text).toContain("human touches per merged item (last 30 days): no data");
    expect(text).toContain("median hours waiting on the owner (last 30 days): no data");
    expect(text).toContain("revert/fix-forward rate (last 30 days): no data");
  });
});

describe("stats config", () => {
  it("defaults min_sample to 10 and keeps the weights as given", () => {
    expect(STATS_MIN_SAMPLE_DEFAULT).toBe(10);
    expect(statsConfig({ weights: WEIGHTS })).toEqual({ weights: WEIGHTS, min_sample: 10 });
    expect(statsConfig({ weights: { ...WEIGHTS, minor: 0.5 }, min_sample: 1 })).toEqual({ weights: { ...WEIGHTS, minor: 0.5 }, min_sample: 1 });
  });

  it("fails on a missing, negative or non-number weight, or a bad min_sample", () => {
    expect(() => statsConfig(undefined)).toThrow(/stats\.weights/);
    expect(() => statsConfig({})).toThrow(/stats\.weights/);
    const { critical: _, ...noCritical } = WEIGHTS;
    expect(() => statsConfig({ weights: noCritical })).toThrow(/stats\.weights\.critical/);
    expect(() => statsConfig({ weights: { ...WEIGHTS, major: -1 } })).toThrow(/stats\.weights\.major/);
    expect(() => statsConfig({ weights: { ...WEIGHTS, minor: "1" } })).toThrow(/stats\.weights\.minor/);
    expect(() => statsConfig({ weights: { ...WEIGHTS, none: Number.NaN } })).toThrow(/stats\.weights\.none/);
    for (const min_sample of [0, -1, 1.5, "10", null]) {
      expect(() => statsConfig({ weights: WEIGHTS, min_sample })).toThrow(/stats\.min_sample/);
    }
  });

  it("factory.config.json sets the stats key, loadConfig carries it, and the dials are unchanged", async () => {
    const file = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
    expect(file.stats).toEqual({ weights: WEIGHTS, min_sample: 10 });
    expect(file.dials).toEqual({ spec_gate_min_tier: 1, auto_merge_max_tier: 0 });
    const loaded = await loadConfig(REPO_ROOT);
    expect(loaded.stats).toEqual({ weights: WEIGHTS, min_sample: 10 });
  });

  it("startup fails when factory.config.json has a bad stats key", async () => {
    const real = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempRoot({ ...real, stats: { weights: { ...WEIGHTS, major: -3 } } });
    await expect(loadConfig(dir)).rejects.toThrow(/stats\.weights\.major/);
  });
});

// Issue #775: what the factory files on itself, per kind, over the last 30 days. Done and rejected read each item's close_reason.
describe("factory stats: filings per kind", () => {
  const config: StatsConfig = { weights: WEIGHTS, min_sample: 2 };
  type Close = "completed" | "rejected" | null;

  async function seeded() {
    const clock = new FakeClock("2026-03-01T00:00:00.000Z");
    const { store } = await newStore(clock);
    const { item: sys } = await store.createWorkItem(issue(900), system);
    const { run } = await store.enqueueRun({ work_item_id: sys.id, kind: "improve", idempotency_key: "improve" });
    const window = { window_start: "2026-02-28T00:00:00.000Z" as Timestamp, window_end: "2026-03-01T00:00:00.000Z" as Timestamp };
    const { report } = await store.recordImproveReport({ run_id: run.id, project: PROJECT_KEY, ...window, groups: [], patterns: [] });
    let n = 0;
    const item = async (project: string, close: Close) => {
      const { item } = await store.createWorkItem({ ...issue(++n), project }, system);
      if (close) await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "closed", patch: { stage: "CLOSED", close_reason: close } });
      return item.source;
    };
    const pattern = async (error_code: string, close: Close, project = PROJECT_KEY) => {
      const ref = await item(project, close);
      const { row } = await store.takeFiledPattern({ project, pattern_key: `k${n}`, error_code, detail: "d", report_id: report.id, evidence: 3 });
      await store.setFiledPatternRef(row.id, report.id, ref);
    };
    const proposal = async (close: Close) => {
      const ref = await item(PROJECT_KEY, close);
      const { proposal: p } = await store.recordProposal({
        project: PROJECT_KEY, report_id: report.id, pattern_key: `p${n}`, error_code: "checks_failed", run_count: 2, file: "prompts/review.md", state: "pending", needs_human_merge: false,
      });
      await store.decideProposal(p.id, "promote", "local:owner" as UserId);
      await store.setProposalFiledRef(p.id, ref);
    };
    // Outside the window: 40 days before the stats are read.
    await pattern(HOTSPOT, "rejected");
    await proposal("rejected");
    clock.set("2026-04-01T00:00:00.000Z");
    await pattern(HOTSPOT, "completed");
    await pattern(HOTSPOT, "rejected");
    await pattern(HOTSPOT, "rejected", OTHER_PROJECT_KEY);
    await pattern(HOTSPOT, null);
    await pattern("checks_failed", "rejected");
    await pattern("agent_timed_out", null);
    await proposal("completed");
    // A promoted proposal with no item yet is not counted.
    const { proposal: unfiled } = await store.recordProposal({
      project: PROJECT_KEY, report_id: report.id, pattern_key: "unfiled", error_code: "x", run_count: 2, file: "prompts/review.md", state: "pending", needs_human_merge: false,
    });
    await store.decideProposal(unfiled.id, "promote", "local:owner" as UserId);
    clock.set("2026-04-10T00:00:00.000Z");
    return { store };
  }

  it("counts filed, done and rejected per kind over the last 30 days, across projects", async () => {
    const { store } = await seeded();
    const report = await collectStats(store, config);
    expect(report.filings?.map((r) => r.kind)).toEqual([...FILING_KINDS]);
    expect(report.filings).toEqual([
      { kind: "hotspot", filed: 4, done: 1, rejected: 2 },
      { kind: "failure_pattern", filed: 2, done: 0, rejected: 1 },
      { kind: "proposal", filed: 1, done: 1, rejected: 0 },
    ]);
  });

  it("factory stats prints one row per kind with filed, done and rejected", async () => {
    const { store } = await seeded();
    const lines = formatStatsText(await collectStats(store, config)).split("\n");
    const at = lines.findIndex((l) => /^filed_by_factory\s+filed\s+done\s+rejected$/.test(l));
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 4).map((l) => l.split(/\s{2,}/))).toEqual([["hotspot", "4", "1", "2"], ["failure pattern", "2", "0", "1"], ["proposal", "1", "1", "0"]]);
    expect(lines.join("\n")).toContain("in the last 30 days");
  });
});

describe("the stats store", () => {
  it("is built without migrate(): a fresh SQLite database stays without tables", async () => {
    const real = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempRoot({ ...real, store: { type: "sqlite" } });
    mkdirSync(join(dir, "state", "db"), { recursive: true });
    const loaded = await loadConfig(dir, { platform: "linux" });
    const store = await buildStatsStore(loaded);
    try {
      await expect(store.listStatsRecords(["spec_rejected"])).rejects.toThrow(/no such table/);
    } finally {
      await store.close();
    }
  });
});

/** A throwaway repo root with its own config, prompts, state dir and an empty secret file. */
function tempRoot(config: Record<string, unknown>): string {
  const dir = tempDir("sf-stats-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...config, state_dir: "state", worktrees_dir: "wt" }));
  writeFileSync(join(dir, "secrets.env"), "");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets.env"));
  return dir;
}
