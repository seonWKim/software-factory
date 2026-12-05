import { describe, expect, it } from "vitest";
import type { RunId, Timestamp, WorkerId } from "../src/shared/types.js";
import { MIGRATIONS } from "../src/impl/store/sqlite/schema.js";
import { issue, newStore, system } from "./helpers/store.js";

/** The schema step that adds the improve tables (issue #306): SQLite migration 31. */
const STEP = 31;
const TABLES = ["improve_reports", "filed_patterns"];

/** Column names per table of `CREATE TABLE` statements, in order. Keys and constraints are left out. */
function columnsOf(sql: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\s*\)/g)) {
    const cols = m[2]!.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/^(UNIQUE|KEY|FOREIGN|PRIMARY KEY \()/.test(l));
    out.set(m[1]!, cols.map((l) => l.split(/\s+/)[0]!));
  }
  return out;
}

describe("improve tables: schema", () => {
  it("SQLite migration 31 creates the report and filed-pattern tables; a new store has both, the filed patterns empty", async () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(STEP);
    expect([...columnsOf(MIGRATIONS[STEP - 1]!).keys()]).toEqual(TABLES);
    const { store } = await newStore();
    const v = await store.schemaVersion();
    expect(v.applied).toBe(v.latest);
    expect(v.applied).toBeGreaterThanOrEqual(STEP);
    const tables = await store.listTables();
    for (const t of ["controller_improve_reports", "controller_filed_patterns"]) expect(tables.find((x) => x.name === t), t).toBeDefined();
    expect(tables.find((x) => x.name === "controller_filed_patterns")!.rows).toBe(0);
  });
});

describe("improve: store methods", () => {
  it("enqueueRun queues a run with no transition; the same key again returns that run, created false", async () => {
    const { store } = await newStore();
    const { item } = await store.createWorkItem(issue(1), system);
    const first = await store.enqueueRun({ work_item_id: item.id, kind: "improve", idempotency_key: "k" });
    expect(first).toMatchObject({ created: true, run: { kind: "improve", status: "queued", idempotency_key: "k" } });
    const again = await store.enqueueRun({ work_item_id: item.id, kind: "improve", idempotency_key: "k" });
    expect(again).toEqual({ created: false, run: first.run });
    expect((await store.getWorkItem(item.id))!.version).toBe(item.version);
    expect((await store.listRuns(item.id)).map((r) => r.id)).toEqual([first.run.id]);
  });

  it("listRunsFinishedBetween returns runs finished in [start, end), oldest first", async () => {
    const { store, clock } = await newStore();
    const finish = async (n: number) => {
      await store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } });
      const run = (await store.claimRun({ worker_id: "w" as WorkerId, kinds: ["triage"], lease_ms: 60_000 }))!;
      await store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "x", detail: "", infra: false });
      clock.advance(1_000);
      return run.id;
    };
    const start = clock.now().toISOString() as Timestamp;
    const a = await finish(1);
    const b = await finish(2);
    const end = clock.now().toISOString() as Timestamp;
    await finish(3);
    expect((await store.listRunsFinishedBetween(start, end)).map((r) => r.id)).toEqual([a, b]);
  });

  it("recordImproveReport stores one report per run; a second record keeps the first", async () => {
    const { store } = await newStore();
    const { item } = await store.createWorkItem(issue(1), system);
    const { run } = await store.enqueueRun({ work_item_id: item.id, kind: "improve", idempotency_key: "k" });
    const window = { window_start: "2026-01-01T00:00:00.000Z" as Timestamp, window_end: "2026-01-02T00:00:00.000Z" as Timestamp };
    const group = { error_code: "x", detail: "d", run_ids: ["r1" as RunId], work_item_ids: [item.id] };
    const first = await store.recordImproveReport({ run_id: run.id, project: item.project, ...window, groups: [], patterns: [group] });
    expect(first.created).toBe(true);
    const again = await store.recordImproveReport({ run_id: run.id, project: item.project, ...window, groups: [group], patterns: [] });
    expect(again).toEqual({ created: false, report: first.report });
    expect(await store.getImproveReport(run.id)).toEqual(first.report);
  });
});

describe("improve: filed patterns and the latest report (issue #308)", () => {
  const window = { window_start: "2026-01-01T00:00:00.000Z" as Timestamp, window_end: "2026-01-02T00:00:00.000Z" as Timestamp };

  async function reports(n: number, project?: string) {
    const { store, clock } = await newStore();
    const { item } = await store.createWorkItem(issue(1), system);
    const out = [];
    for (let i = 0; i < n; i++) {
      const { run } = await store.enqueueRun({ work_item_id: item.id, kind: "improve", idempotency_key: `k${i}` });
      out.push((await store.recordImproveReport({ run_id: run.id, project: project ?? item.project, ...window, groups: [], patterns: [] })).report);
      clock.advance(1_000);
    }
    return { store, clock, item, reports: out };
  }

  it("getLatestImproveReport returns the newest report of a project, or of any project; null when there is none", async () => {
    const { store } = await newStore();
    expect(await store.getLatestImproveReport()).toBeNull();
    const { store: s2, item, reports: [a, b] } = await reports(2);
    expect(await s2.getLatestImproveReport(item.project)).toEqual(b);
    expect(await s2.getLatestImproveReport()).toEqual(b);
    expect(await s2.getLatestImproveReport("another-project")).toBeNull();
    expect((await s2.listImproveReports(item.project, a!.created_at)).map((r) => r.id)).toEqual([a!.id, b!.id]);
    expect((await s2.listImproveReports(item.project, b!.created_at)).map((r) => r.id)).toEqual([b!.id]);
  });

  it("setImproveGroups replaces a report's groups", async () => {
    const { store, item, reports: [a] } = await reports(1);
    const group = { error_code: "x", detail: "d", run_ids: ["r1" as RunId], work_item_ids: [item.id], filing: { status: "skipped" as const, reason: "issue_cap" as const } };
    await store.setImproveGroups(a!.id, [group]);
    expect((await store.getImproveReport(a!.run_id))!.groups).toEqual([group]);
  });

  it("takeFiledPattern claims once per (project, key); setFiledPatternRef sets the item while that report holds it", async () => {
    const { store, item, reports: [a, b] } = await reports(2);
    const input = { project: item.project, pattern_key: "abc", error_code: "x", detail: "d", report_id: a!.id };
    expect(await store.getFiledPattern(item.project, "abc")).toBeNull();
    const claimed = (await store.takeFiledPattern(input)).row;
    expect(claimed).toMatchObject({ ...input, filed_ref: null });
    expect((await store.takeFiledPattern({ ...input, report_id: b!.id })).row).toEqual(claimed);
    const ref = { type: "local", id: "local-filed-1", link: "local:local-filed-1" };
    await store.setFiledPatternRef(claimed.id, b!.id, ref);
    expect((await store.getFiledPattern(item.project, "abc"))!.filed_ref).toBeNull();
    await store.setFiledPatternRef(claimed.id, a!.id, ref);
    expect(await store.getFiledPattern(item.project, "abc")).toEqual({ ...claimed, filed_ref: ref });
  });

  it("listFiledPatternsWithin reads the filed rows of every project claimed within the window of the store's clock, oldest first; a claim with no item is left out", async () => {
    const { store, clock } = await newStore();
    const { item } = await store.createWorkItem(issue(1), system);
    const { item: other } = await store.createWorkItem({ ...issue(2), project: "github:github.com:R_kgDOrepo2" }, system);
    const report = async (n: number, project: string) => {
      const { run } = await store.enqueueRun({ work_item_id: n === 2 ? other.id : item.id, kind: "improve", idempotency_key: `r${n}-${clock.now().getTime()}` });
      return (await store.recordImproveReport({ run_id: run.id, project, window_start: "2026-01-01T00:00:00.000Z" as Timestamp, window_end: "2026-01-02T00:00:00.000Z" as Timestamp, groups: [], patterns: [] })).report;
    };
    const file = async (key: string, project: string, n: number, ref: boolean) => {
      const r = await report(n, project);
      const { row } = await store.takeFiledPattern({ project, pattern_key: key, error_code: "x", detail: "d", report_id: r.id, evidence: 2 });
      if (ref) await store.setFiledPatternRef(row.id, r.id, { type: "local", id: `f-${key}`, link: "" });
      clock.advance(1_000);
    };
    await file("old", item.project, 1, true);
    const since = clock.now().toISOString() as Timestamp;
    await file("mine", item.project, 1, true);
    await file("theirs", other.project, 2, true);
    await file("unfiled", item.project, 1, false);
    const within = clock.now().getTime() - Date.parse(since);
    const { since: read, rows } = await store.listFiledPatternsWithin(within);
    expect(read).toBe(since);
    expect(rows.map((p) => [p.pattern_key, p.project, p.evidence])).toEqual([["mine", item.project, 2], ["theirs", other.project, 2]]);
  });

  it("a replace claim takes the row over from the named report only, with no item", async () => {
    const { store, item, reports: [a, b, c] } = await reports(3);
    const input = { project: item.project, pattern_key: "abc", error_code: "x", detail: "d", report_id: a!.id };
    const first = (await store.takeFiledPattern(input)).row;
    await store.setFiledPatternRef(first.id, a!.id, { type: "local", id: "old", link: "" });
    // Naming a report that does not hold it changes nothing.
    expect((await store.takeFiledPattern({ ...input, report_id: c!.id }, { replace: b!.id })).row).toMatchObject({ report_id: a!.id, filed_ref: { id: "old" } });
    expect((await store.takeFiledPattern({ ...input, report_id: b!.id }, { replace: a!.id })).row).toMatchObject({ id: first.id, report_id: b!.id, filed_ref: null });
    expect((await store.takeFiledPattern({ ...input, report_id: c!.id }, { replace: a!.id })).row).toMatchObject({ report_id: b!.id });
  });
});
