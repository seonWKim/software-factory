// The owner's daily audit of automatic merges (design 05-alarms, 06-measurement). Once per UTC day this step samples
// up to AUDIT_SAMPLE of the previous UTC day's merges made by `system:auto`, the first by merge sha so a re-run picks
// the same ones, and files one `audit_sample` alert per sample through the kernel's `audit_sample` write: the sample
// row and its alert commit together, so a repeat inserts and files nothing. The detail names the item id and the short
// sha, never the title, and is scanned as UI text first. The alert holds no item and stays open until dismissed. The
// day cache is set only after the commit, so a failed commit is tried again on the next poll.

import { AUTO_ACTOR } from "../../../shared/policy.js";
import type { Timestamp } from "../../../shared/types.js";
import { ALERT_DEDUPE_MS } from "../../../shared/alerts.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

/** How many of a day's automatic merges are sampled. */
export const AUDIT_SAMPLE = 2;
const DAY_MS = 86_400_000;

export class AuditSampleUnit {
  constructor(private readonly c: Ctx) {}

  /** The UTC day this process sampled: a cache only; the sample table's primary key is the shared mark. */
  day: string | null = null;

  async sampleStep(): Promise<void> {
    const k = this.c.k;
    const now = k.nowMs();
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.day === day) return;
    const start = Date.parse(`${day}T00:00:00.000Z`);
    const from = new Date(start - DAY_MS).toISOString();
    const to = new Date(start).toISOString();
    const merges = (await k.reader.listMergeEvaluations(from as Timestamp))
      .filter((m) => m.merged_by === AUTO_ACTOR && m.merged_at >= from && m.merged_at < to)
      .sort((a, b) => (a.merge_sha < b.merge_sha ? -1 : a.merge_sha > b.merge_sha ? 1 : 0))
      .slice(0, AUDIT_SAMPLE);
    const writes = [];
    for (const m of merges) {
      const detail = `Look at ${m.work_item_id}, merged automatically as ${m.merge_sha.slice(0, 12)}`;
      const clean = (await k.reader.scan("ui", detail)).clean;
      writes.push({
        kind: "audit_sample" as const,
        sample: { merge_sha: m.merge_sha, work_item_id: m.work_item_id, at: new Date(now).toISOString() as Timestamp },
        alert: { pattern: "audit_sample" as const, pattern_key: `audit_sample:${m.merge_sha}`, error_code: "audit_sample", count: 1, detail: clean ? detail : null },
        dedupe_ms: ALERT_DEDUPE_MS,
      });
    }
    if (writes.length > 0) await k.commit({ writes });
    this.day = day;
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "audit-sample": AuditSampleUnit;
  }
}

export default controllerUnit({
  name: "audit-sample",
  create: (c: Ctx) => new AuditSampleUnit(c),
  steps: [{ name: "audit sample", every: "poll", order: 76, run: (u) => u.sampleStep() }],
});
