// Main's own checks on the forge (design 05-alarms, main_checks). A pure step on the poll: `load` reads the commits last
// pushed to the base branch once per 5-minute slot, when the selected forge can (GitHub; the local forge has no such
// read), and `decide` raises one alarm while main fails, keeps its detail up to date and clears it once main passes.
// Only a notice: no gate, merge or review reads it.

import { ALERT_DEDUPE_MS } from "../../../shared/alerts.js";
import { errorText } from "../../../shared/log.js";
import type { Tick } from "../../../shared/ticks/tick-generator.js";
import type { UserId } from "../../../shared/types.js";
import type { ControllerReader, ControllerWrite } from "../kernel.js";
import type { ControllerDecision, Ctx } from "../context.js";
import { controllerUnit } from "../context.js";
import { SYSTEM } from "../support.js";
import { keptStarts, mainState, startUnknown } from "./rules.js";

const SLOT_MS = 5 * 60_000;
/** Most alerts read to find the open one, as the status views read (src/ui/alarms.ts). */
const ALERTS_READ = 100;

export class MainChecksUnit {
  /** The last slot this process read in. Only a limit on reads: another worker reading the same slot decides the same writes. */
  private slot = -1;

  constructor(private readonly c: Ctx) {}

  async load(r: ControllerReader, tick: Tick): Promise<ControllerWrite[]> {
    const now = Date.parse(tick.now);
    const slot = Math.floor(now / SLOT_MS);
    if (!r.forge?.mainRuns || slot === this.slot) return [];
    this.slot = slot; // before the read: a failed one waits for the next slot too
    const branch = this.c.k.live.config().repo.base_branch;
    const pattern_key = `main_checks:${branch}`;
    let runs;
    try {
      runs = await r.forge.mainRuns();
    } catch (err) {
      this.c.k.d.log.warn("reading main's checks failed", { error: errorText(err) });
      return [];
    }
    const last = (await r.listAlerts({ limit: ALERTS_READ })).find((a) => a.pattern_key === pattern_key);
    const dismissed = last?.dismissed_at !== undefined && last.dismissed_at >= last.created_at ? Date.parse(last.dismissed_at) : null;
    const open = last && dismissed === null ? last : null;
    const kept = keptStarts(open?.detail);
    let state = mainState(runs, branch, now, kept);
    if (startUnknown(state)) {
      // A start the 5 pushes do not reach: read back once, up to 20 pushes (the 20-push marker then stops a further read).
      try {
        state = mainState(await r.forge.mainRuns({ deeper: true }), branch, now, kept);
      } catch (err) {
        this.c.k.d.log.warn("reading main's checks deeper failed", { error: errorText(err) });
      }
    }
    if (state.kind === "unknown") return [];
    if (state.kind === "green") return open ? [{ kind: "host_alert_clear", alert_id: open.id, actor: SYSTEM.id as UserId }] : [];
    const detail = (await r.scan("ui", state.detail)).clean ? state.detail : null;
    if (open) return open.detail === detail ? [] : [{ kind: "alert_detail", alert_id: open.id, detail }];
    // Dismissed by the owner: the alarm comes back only for something that happened since.
    if (dismissed !== null && state.at <= dismissed) return [];
    return [{ kind: "alert", alert: { pattern: "main_checks", pattern_key, error_code: "main_checks", count: state.count, detail }, dedupe_ms: ALERT_DEDUPE_MS }];
  }

  decide(writes: ControllerWrite[]): ControllerDecision {
    return { writes };
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "main-checks": MainChecksUnit;
  }
}

export default controllerUnit({
  name: "main-checks",
  create: (c: Ctx) => new MainChecksUnit(c),
  steps: [
    {
      name: "main checks", every: "poll", order: 74,
      load: (u, r, tick) => u.load(r, tick),
      decide: (u, writes: ControllerWrite[]) => u.decide(writes),
    },
  ],
});
