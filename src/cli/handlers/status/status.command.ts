import { join } from "node:path";
import { SUPERVISOR_STATUS_FILE } from "../../../shared/updater.js";
import { modelStallLine, readFactoryStatus, roleLines } from "../../../ui/factory-status.js";
import { defineCommand } from "../../command.js";
import { statusLines, trailLines } from "./lines.js";

export default defineCommand({
  names: ["status"],
  usage: `  status [id] [--raw|--json]  one line per work item (short ID, title, state, what needs you); --raw the table, --json the list as JSON; an ID: its state_changes trail`,
  async run(args, ctx) {
    const app = await ctx.wiring.build(await ctx.load());
    const flag = args.find((a) => a.startsWith("--"));
    const [target] = args.filter((a) => !a.startsWith("--"));
    if (target) {
      const { resolveItem } = await import("../../../core/local-cli-refs.js"); // loaded only for an ID
      const item = await resolveItem(app.store, target);
      if ("lines" in item) {
        for (const line of item.lines) console.error(line);
        await app.close();
        return item.code;
      }
      const state_changes = await app.store.listStateChanges(item.id);
      if (flag === "--json") console.log(JSON.stringify({ item, runs: await app.store.listRuns(item.id), state_changes }, null, 2));
      else for (const line of trailLines(state_changes, { title: item.title, id: item.id, verdicts: await app.store.listVerdicts(item.id), token_cost: item.token_cost })) console.log(line);
    } else {
      // While a stall pause is in effect (design §5 Restarts), say so above the table.
      const stall = await modelStallLine(app.store);
      if (stall) console.log(stall);
      // The running factory's own loops (outbound), from the status file; no git read for the update's changes.
      const factory = await readFactoryStatus(join(app.loaded.stateDir, SUPERVISOR_STATUS_FILE), app.loaded.config.workers, undefined, async () => ({ count: null, subjects: [] }));
      for (const line of roleLines(factory)) console.log(line);
      const items = await app.store.listWorkItems(50);
      const fields = items.map(({ id, source, stage, blocked_on, blocked_reason, tier, loop_count, change_ref, version }) =>
        ({ id, source: source.id, stage, blocked_on, blocked_reason, tier, loop_count, change_ref, version }));
      if (flag === "--json") console.log(JSON.stringify(fields, null, 2));
      else if (flag === "--raw") console.table(fields);
      else {
        // Loaded only here: the other forms of status need none of the dashboard's list code.
        const [{ NO_FILTERS }, { listRows }, { Withholder }, { systemActions }, { needsYouCount }, { holdingNow }, { effectiveGlobal }] = await Promise.all([
          import("../../../ui/filters.js"), import("../../../ui/list.js"), import("../../../ui/withhold.js"), import("../../../ui/system-actions.js"),
          import("../../../ui/needs-you.js"), import("../../../ui/priority.js"), import("../../../ui/settings-api.js"),
        ]);
        // The dashboard's own ranked rows (listRows), so the state words match its list.
        const rowCtx = { store: app.store, w: new Withholder(await new ctx.wiring.Plugins(app.loaded).scanner(app.secrets)), now: app.clock.now(), lease_ms: app.loaded.config.lease_ms };
        const ids = new Set(items.map((i) => i.id));
        // The owner line from the dashboard's own count: its system actions and its holding rule (review_time), on the same store.
        const now = rowCtx.now;
        const { migrate } = app as typeof app & { migrate?: import("../../../ui/migrate-api.js").UiMigrate }; // compose.ts build's migrate part, as the dashboard gets it
        const actions = (await systemActions({ store: app.store, factory: null, deps: migrate ? { migrate } : {}, now, dashboardRev: null })).map((a) => a.text);
        const { value: review_time } = await effectiveGlobal({ store: app.store, settings: { base: ctx.wiring.settingsBase(app.loaded) } } as unknown as Parameters<typeof effectiveGlobal>[0], "review_time");
        const count = await needsYouCount(app.store, actions, holdingNow(review_time, now));
        for (const line of statusLines((await listRows(rowCtx, NO_FILTERS)).filter((r) => ids.has(r.item.id)), { count, actions })) console.log(line);
      }
    }
    await app.close();
    return 0;
  },
});
