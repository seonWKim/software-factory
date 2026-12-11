import { collectStats, formatStatsText } from "../../../core/stats.js";
import { defineCommand, type CommandContext } from "../../command.js";
import { FLOW_RANGES, flowLines, flowRange, type FlowAnswer } from "./stats-flow.js";

/** Runs `stats --flow`: 0, or 1 with the usage on a bad range. */
async function runFlow(args: readonly string[], ctx: CommandContext): Promise<number> {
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
    const [{ efficiency }, { Withholder }, { resolveSettings }] = await Promise.all([import("../../../ui/efficiency.js"), import("../../../ui/withhold.js"), import("../../../core/settings.js")]);
    const w = new Withholder(scanner);
    const base = resolveSettings(ctx.wiring.settingsBase(loaded), []);
    const workers = { base: base.values.workers, cap: base.workers_cap };
    const r = await efficiency({ store, text: async (v) => (await w.plain(v)).text, now: clock.now(), workers }, new URLSearchParams({ range }));
    if (r.status !== 200) {
      console.error((r.value as { error: string }).error);
      return 1;
    }
    console.log(args.includes("--json") ? JSON.stringify(r.value, null, 2) : flowLines(r.value as FlowAnswer).join("\n"));
  } finally {
    await store.close();
  }
  return 0;
}


export default defineCommand({
  names: ["stats"],
  usage: `  stats        per-tier counts of closed items, feedback rate, /reject, /retry, token_cost (read-only)
               --json for one JSON object
               --flow [--range 24h|7d|30d|90d] [--json]  lead time, waits by cause, utilization, queued-run wait, failures, hotspot files (default range 7d)`,
  async run(args, ctx) {
    if (args.includes("--flow")) return runFlow(args, ctx);
    const loaded = await ctx.load();
    // Read-only: no build() (it migrates), no transition. Changes no dial.
    const store = await ctx.wiring.buildStatsStore(loaded);
    try {
      const report = await collectStats(store, loaded.stats);
      console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatStatsText(report));
    } finally {
      await store.close();
    }
    return 0;
  },
});
