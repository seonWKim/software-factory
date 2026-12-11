import { collectStats, formatStatsText } from "../../../core/stats.js";
import { defineCommand } from "../../command.js";
import { runFlow } from "./stats-flow.js";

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
