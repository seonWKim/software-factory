// The permission window's end (design 08-permissions, `permission_window`, RFC 0028 P7). On the poll tick, a window whose
// end has come (the tick's time, from the injected Clock) gets one report in the Factory thread, keyed by the window's ID,
// and is cleared. The window lives in the store, so any worker may find it; the report is idempotent (the kernel's write
// looks for the window's ID in the thread first), so a second pass or replica posts nothing more.

import type { ControllerReader } from "../kernel.js";
import type { ControllerDecision, Ctx } from "../context.js";
import { controllerUnit } from "../context.js";
import type { Tick } from "../../../shared/ticks/tick-generator.js";
import { type PermissionWindow } from "../../../shared/settings-keys.js";
import { windowOfJson } from "../../settings/permission-window.setting.js";

export class AutoWindowUnit {
  constructor(private readonly c: Ctx) {}

  /** The stored window, or null for none. */
  async load(r: ControllerReader): Promise<PermissionWindow | null> {
    return windowOfJson((await r.listSettingOverrides()).find((o) => o.key === "permission_window" && o.project === "")?.value);
  }

  /** A window whose end has come: its one report. Before its end, or with none, nothing. */
  decide(w: PermissionWindow | null, tick: Tick): ControllerDecision {
    if (w === null || new Date(tick.now).getTime() < Date.parse(w.ends_at)) return { writes: [] };
    return { writes: [{ kind: "window_report", window_id: w.id, text: `The chat's ${w.mode} window ended at ${w.ends_at}; writes in this chat follow the stored permission mode again.` }] };
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "auto-window": AutoWindowUnit;
  }
}

export default controllerUnit({
  name: "auto-window",
  create: (c: Ctx) => new AutoWindowUnit(c),
  steps: [
    {
      name: "auto window", every: "poll", order: 83,
      load: (u, r) => u.load(r),
      decide: (u, loaded: PermissionWindow | null, tick) => u.decide(loaded, tick),
    },
  ],
});
