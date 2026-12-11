// `factory stats --flow` (design 06-efficiency): the flow figures of the Efficiency read, as text or JSON. The figures
// come from the efficiency handler (src/ui/efficiency.ts), the same one GET /api/v1/efficiency calls; nothing is
// computed here. Read-only: the stats store, no migrate, no write.

import type { CapacityBlocks, WorkersBase } from "../../../core/capacity.js";
import type { Efficiency } from "../../../core/efficiency.js";
import { resolveSettings } from "../../../core/settings.js";
import type { CommandContext } from "../../command.js";

export const FLOW_RANGES = ["24h", "7d", "30d", "90d"] as const;
/** The hotspot files printed (`files.by_runs`). */
const TOP_FILES = 10;

/** The `--range` value (`--range 7d` or `--range=7d`); the default 7d; null: not one of FLOW_RANGES. */
export function flowRange(args: readonly string[]): string | null {
  const i = args.findIndex((a) => a === "--range" || a.startsWith("--range="));
  if (i < 0) return "7d";
  const value = args[i]!.startsWith("--range=") ? args[i]!.slice("--range=".length) : args[i + 1];
  return FLOW_RANGES.find((r) => r === value) ?? null;
}

const NOT_RECORDED = "not recorded";
const hours = (h: number): string => `${h.toFixed(1)} h`;
const percent = (share: number | null): string => (share === null ? "-" : `${Math.round(share * 100)}%`);

/** A duration in ms as the largest readable unit; null: no data. */
function duration(ms: number | null): string {
  if (ms === null) return "no data";
  const h = ms / 3_600_000;
  return h >= 48 ? `${(h / 24).toFixed(1)} d` : h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(ms / 60_000)} min`;
}

type Split = Efficiency["flow"]["waits"]["finished"];

function waitLines(title: string, split: Split): string[] {
  const rows = Object.entries(split.causes).map(([cause, v]) => (v === null ? `  ${cause}: no data` : `  ${cause}: ${hours(v.hours)}, ${v.counted ? percent(v.share) : "not counted"}`));
  return [`${title} (${hours(split.hours)}):`, ...rows];
}

/** The flow view of the handler's answer, one line each. */
export function flowLines(e: Efficiency & CapacityBlocks): string[] {
  const lines = [`Flow, ${e.range.from} to ${e.range.to}`, `Lead time: p50 ${duration(e.flow.lead.p50)}, p90 ${duration(e.flow.lead.p90)}`];
  lines.push("", ...waitLines("Waits by cause, finished items", e.flow.waits.finished), "", ...waitLines("Waits by cause, open items", e.flow.waits.open));
  const u = e.capacity.utilization;
  lines.push("", `Utilization: ${u === null ? "no data" : u === NOT_RECORDED ? NOT_RECORDED : percent(u)}`);
  lines.push("", "Queued-run wait by cause:");
  for (const [cause, v] of Object.entries(e.run_waits.causes)) lines.push(`  ${cause}: ${typeof v === "string" ? v : hours(v.hours)}`);
  lines.push("", "Failures by code:");
  if (e.failures.by_code.length === 0) lines.push("  none");
  for (const f of e.failures.by_code) lines.push(`  ${f.error_code} (${f.failure_class ?? "no class"}): ${f.count}, ${f.worker_hours.toFixed(1)} worker-hours`);
  lines.push("", `Hotspot files (top ${TOP_FILES}, by runs):`);
  if (e.files.by_runs.length === 0) lines.push("  none");
  for (const f of e.files.by_runs.slice(0, TOP_FILES)) lines.push(`  ${f.path}: ${f.count}`);
  return lines;
}

/** Runs `stats --flow`: 0, or 1 with the usage on a bad range. */
export async function runFlow(args: readonly string[], ctx: CommandContext): Promise<number> {
  const range = flowRange(args);
  if (range === null) {
    console.error(`--range takes ${FLOW_RANGES.join(", ")}.\n\n${ctx.usage}`);
    return 1;
  }
  const loaded = await ctx.load();
  const p = new ctx.wiring.Plugins(loaded);
  const clock = await p.clock();
  const secrets = await p.secrets();
  const scanner = await p.scanner(secrets);
  // Read-only: the stats store, no migrate.
  const store = await ctx.wiring.buildStatsStore(loaded);
  try {
    const [{ efficiency }, { Withholder }] = await Promise.all([import("../../../ui/efficiency.js"), import("../../../ui/withhold.js")]);
    const w = new Withholder(scanner);
    const base = resolveSettings(ctx.wiring.settingsBase(loaded), []);
    const workers: WorkersBase = { base: base.values.workers, cap: base.workers_cap };
    const r = await efficiency({ store, text: async (v) => (await w.plain(v)).text, now: clock.now(), workers }, new URLSearchParams({ range }));
    if (r.status !== 200) {
      console.error((r.value as { error: string }).error);
      return 1;
    }
    console.log(args.includes("--json") ? JSON.stringify(r.value, null, 2) : flowLines(r.value as Efficiency & CapacityBlocks).join("\n"));
  } finally {
    await store.close();
  }
  return 0;
}
