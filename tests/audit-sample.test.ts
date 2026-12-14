// The daily audit sample (design 05-alarms): the unit on a fake kernel over a real store; no live service.

import { describe, expect, it } from "vitest";
import { AUDIT_SAMPLE, AuditSampleUnit } from "../src/controller/units/audit-sample/audit-sample.unit.js";
import { alarmText, alarmsFor, openAlarms } from "../src/ui/alarms.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { issue, newStore, system } from "./helpers/store.js";

type Ctx = ConstructorParameters<typeof AuditSampleUnit>[0];

const NOW = Date.parse("2026-12-14T09:00:00Z");

async function setup() {
  const { store } = await newStore();
  const sql = store as unknown as SqlFactoryStore;
  const now = { ms: NOW };
  let n = 0;
  const merge = async (sha: string, merged_by: string, merged_at: string) => {
    const { item } = await store.createWorkItem(issue(++n), system);
    await sql.db.run(
      "INSERT INTO controller_merge_evaluations (work_item_id, merge_sha, tier, merged_by, token_cost, merged_at) VALUES (?, ?, 2, ?, 0, ?)",
      [item.id, sha, merged_by, merged_at],
    );
    return item;
  };
  const commit = async (b: { writes: { kind: string; sample: Parameters<FactoryStore["recordAuditSample"]>[0]; alert: Parameters<FactoryStore["recordAlert"]>[0]; dedupe_ms: number }[] }) => {
    for (const w of b.writes) if (w.kind === "audit_sample") await store.recordAuditSampleAndAlert(w.sample, w.alert, w.dedupe_ms);
  };
  const reader = { scan: async () => ({ clean: true }), listMergeEvaluations: (s: Parameters<FactoryStore["listMergeEvaluations"]>[0]) => store.listMergeEvaluations(s) };
  const ctx = { k: { nowMs: () => now.ms, reader, commit } } as unknown as Ctx;
  const alerts = async () => (await store.listAlerts({ limit: 100 })).filter((a) => a.pattern === "audit_sample");
  const samples = async () => sql.db.all("SELECT merge_sha FROM controller_audit_samples ORDER BY merge_sha");
  return { store, now, merge, unit: () => new AuditSampleUnit(ctx), alerts, samples };
}

describe("the daily audit sample", () => {
  it("samples at most two of the previous UTC day's automatic merges, by merge sha, one alert each", async () => {
    const t = await setup();
    await t.merge("ccc333", "system:auto", "2026-12-13T10:00:00.000Z");
    const a = await t.merge("aaa111", "system:auto", "2026-12-13T23:59:59.000Z");
    await t.merge("bbb222", "system:auto", "2026-12-13T00:00:00.000Z");
    await t.merge("old000", "system:auto", "2026-12-12T23:59:59.000Z"); // the day before
    await t.merge("today1", "system:auto", "2026-12-14T01:00:00.000Z"); // today
    await t.merge("human1", "github:7", "2026-12-13T12:00:00.000Z"); // not automatic
    await t.unit().sampleStep();
    expect(AUDIT_SAMPLE).toBe(2);
    expect((await t.samples()).map((r) => r.merge_sha)).toEqual(["aaa111", "bbb222"]);
    const alerts = await t.alerts();
    expect(alerts.map((x) => x.pattern_key).sort()).toEqual(["audit_sample:aaa111", "audit_sample:bbb222"]);
    const alert = alerts.find((x) => x.pattern_key === "audit_sample:aaa111")!;
    expect(alert.pattern).toBe("audit_sample");
    expect(alert.detail).toContain(a.id);
    expect(alert.detail).toContain("aaa111");
    expect(alert.detail).not.toContain(a.title);
  });

  it("a day with no automatic merges records no sample and files no alert", async () => {
    const t = await setup();
    await t.merge("human1", "github:7", "2026-12-13T12:00:00.000Z");
    await t.unit().sampleStep();
    expect(await t.samples()).toEqual([]);
    expect(await t.alerts()).toEqual([]);
  });

  it("a second run for the same day, in this or another process, inserts no sample and files no alert", async () => {
    const t = await setup();
    await t.merge("aaa111", "system:auto", "2026-12-13T10:00:00.000Z");
    const first = t.unit();
    await first.sampleStep();
    await first.sampleStep();
    await t.unit().sampleStep(); // another process: no day cache
    expect(await t.samples()).toHaveLength(1);
    expect(await t.alerts()).toHaveLength(1);
  });

  it("the store writes sample and alert together, and no alert when the sample already exists", async () => {
    const t = await setup();
    const it = await t.merge("aaa111", "system:auto", "2026-12-13T10:00:00.000Z");
    const sample = { merge_sha: "aaa111", work_item_id: it.id, at: "2026-12-14T09:00:00.000Z" as never };
    expect(await t.store.recordAuditSample(sample)).toBe(true); // sampled earlier, without an alert
    const alert = { pattern: "audit_sample" as const, pattern_key: "audit_sample:aaa111", error_code: "audit_sample", count: 1, detail: "x" };
    expect(await t.store.recordAuditSampleAndAlert(sample, alert, 1000)).toBe(false);
    expect(await t.alerts()).toEqual([]);
  });

  it("the alert holds no item, stays open until dismissed, and does not stop auto mode", async () => {
    const t = await setup();
    const it = await t.merge("aaa111", "system:auto", "2026-12-13T10:00:00.000Z");
    await t.unit().sampleStep();
    const [alert] = await t.alerts();
    expect(Object.keys(alert!)).not.toContain("work_item_id");
    expect(alarmsFor([alert!], it, [])).toEqual([]); // on no item's page
    expect(alarmText(alert!)).toContain("nothing is stopped");
    const far = new Date(Date.parse(alert!.created_at) + 30 * 86_400_000);
    expect((await openAlarms(t.store, far)).map((a) => a.pattern)).toContain("audit_sample");
    await t.store.dismissAlert(alert!.id, system.id as never);
    expect((await openAlarms(t.store, far)).map((a) => a.pattern)).not.toContain("audit_sample");
  });
});
