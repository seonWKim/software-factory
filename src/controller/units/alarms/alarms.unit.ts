// The alarm patterns across items and the restart list.
// Moved out of the legacy controller (RFC 0015 M5); its I/O is still inline (unit-purity ratchet).

import { HELD_ITEMS, type HeldPattern, RESTART_WINDOW_MS, alarmStep, heldKey, holdPatch, releasePatch, stopsAuto } from "../../../core/alarms.js";
import { ALARM_DEFAULTS, STALL_DEFAULTS } from "../../../core/config.js";
import { SYSTEM } from "../support.js";
import type { RunId, Timestamp, WorkItemId } from "../../../shared/types.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

declare module "../../../core/controller-deps.js" {
  interface ControllerDeps {
    /** The newest commit time in a session run's folder on this host (sessionLastCommit), built once by compose.ts. Absent: an idle session counts from its start. */
    session_last_commit?: (run: { run_id: RunId; work_item_id: WorkItemId }) => Promise<Timestamp | null>;
  }
}

/** The alarm patterns across items and the restart list. */
export class AlarmsUnit {
  constructor(private readonly c: Ctx) {}

  /**
   * Looks across items for the three alarm patterns; reads only the store and the restart list. This host's
   * restarts are stored first, one conditional insert each (design 05-restarts, restart history), and counted as
   * the host lists them. A process with no restart list of its own counts the store's restarts of every host.
   */
  async alarmsStep(): Promise<void> {
    const c = this.c.k.cfg;
    const live = this.c.k.live.values();
    const store = this.c.k.d.store;
    const own = this.c.k.d.restarts;
    const restarts = async () => {
      if (!own) return store.listChildRestartsWithin(RESTART_WINDOW_MS);
      const list = await own();
      for (const r of list) await store.recordChildRestart(r);
      return list;
    };
    const stored = await alarmStep(
      {
        store, scanner: this.c.k.d.scanner, clock: this.c.k.d.clock, log: this.c.k.d.log, project: this.c.k.project(), restarts,
        hold: (p) => this.holdItems(p), ...(this.c.k.d.session_last_commit ? { lastCommit: this.c.k.d.session_last_commit } : {}),
        comment: (ref, body, marker) => this.c.unit("improve").commentFiled(ref, body, marker),
      },
      {
        alarm_repeat_count: c.alarm_repeat_count ?? ALARM_DEFAULTS.alarm_repeat_count,
        alarm_window_minutes: c.alarm_window_minutes ?? ALARM_DEFAULTS.alarm_window_minutes,
        alarm_restart_count: c.alarm_restart_count ?? ALARM_DEFAULTS.alarm_restart_count,
        probe_interval_ms: c.probe_interval_ms ?? STALL_DEFAULTS.probe_interval_ms,
        spend: { daily_usd: live["spend.daily_budget_usd"], weekly_usd: live["spend.weekly_budget_usd"] },
        session_idle_hours: live.session_idle_hours,
        stall_minutes: c.stall_minutes ?? STALL_DEFAULTS.stall_minutes,
      },
    );
    // Only a crash loop stops auto mode (design 03-risk); an agent-run alarm held its items in the step, and a spend
    // alert only alerts (design 06-spend).
    const loop = stored.find(stopsAuto);
    if (loop) await this.c.unit("local-merge").stopAuto(this.c.k.cfg.project.key, "failure_alert", `the ${loop.pattern} alarm (${loop.error_code}, ${loop.count})`);
    await this.releaseStep();
  }

  /**
   * Holds the items a filed or recurring pattern hit (design 05-alarms): each open item nothing else blocks gets
   * `blocked_on: human`, `recurring_failure`, the pattern key in the state change, so its queued runs are not
   * claimed and other items keep running. An item filed as a fix is never held. A conditional transition per item,
   * so a second call changes nothing.
   */
  async holdItems(p: HeldPattern): Promise<void> {
    for (const id of p.work_item_ids) {
      await this.c.unit("transitions").decide(id, async (it) => {
        const hold = holdPatch(it, p.pattern_key);
        return hold && !(await this.c.unit("improve").fixPattern(it)) ? { ...hold, actor: SYSTEM } : null;
      });
    }
  }

  /**
   * Releases held items whose pattern's fix item merged (closed with a merge sha): `blocked_on: none`, so their queued
   * runs are claimed again for a retry. Reads the held items (`HELD_ITEMS`) and their hold's pattern key; a hold with
   * none (a stall streak, design 05-restarts) waits for `/retry`. Safe to run twice.
   */
  async releaseStep(): Promise<void> {
    const store = this.c.k.d.store;
    for (const it of await store.listWorkItemsWhere({ ...HELD_ITEMS, limit: 500 })) {
      const changes = () => this.c.k.reader.listStateChanges(it.id);
      const key = await heldKey(it, changes);
      if (key === null) continue;
      const ref = (await store.getFiledPattern(it.project, key))?.filed_ref;
      const fix = ref ? await store.getWorkItemBySource(ref.type, ref.id) : null;
      if (!releasePatch(it, key, fix)) continue;
      await this.c.unit("transitions").decide(it.id, (cur) => {
        const release = releasePatch(cur, key, fix);
        return release ? { ...release, actor: SYSTEM } : null;
      });
    }
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "alarms": AlarmsUnit;
  }
}

export default controllerUnit({
  name: "alarms",
  create: (c: Ctx) => new AlarmsUnit(c),
  steps: [
    { name: "alarms", every: "poll", order: 70, run: (u) => u.alarmsStep() },
  ],
});
