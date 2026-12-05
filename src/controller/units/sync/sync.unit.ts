// The sync lease step and what other units ask of it: which replica syncs, whether optional forge reads wait. The
// fence rules of a synced write are core/lease.ts's SyncFences, shared with the outbound role.
// Moved out of the legacy controller (RFC 0015 M5); its I/O is still inline (unit-purity ratchet).

import { SyncFences, type TickLease } from "../../../core/lease.js";
import { GITHUB_SOURCE_TYPE } from "../support.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

/** The sync lease step and what other units ask of it: which replica syncs, whether optional forge reads wait. */
export class SyncUnit {
  constructor(private readonly c: Ctx) {
    this.sync = c.k.d.sync ?? null;
    this.fences = new SyncFences(this.sync, c.k.d.store, GITHUB_SOURCE_TYPE);
  }

  /** The sync lease (design 05-coordination), from the role: only its holder delivers the synced type's outbox rows. */
  readonly sync: TickLease | null;
  /** The fence rules of a synced write, shared with the outbound role. */
  private readonly fences: SyncFences;

  /**
   * One step of the sync lease (design 05-coordination): the holder renews, another replica takes it once it is
   * free; at most one store call per heartbeat_ms. Then the shared forge budget is read, at most once per tick.
   */
  async syncStep(): Promise<void> {
    if (!this.sync) return;
    await this.sync.tick();
    await this.c.k.d.refresh_forge_budget?.();
  }

  /** True while another replica holds the sync lease: this one makes none of the sync's forge calls. */
  syncedElsewhere(): boolean {
    return this.fences.syncedElsewhere();
  }

  /**
   * True while optional forge reads wait: any source's request budget is low (`lowBudget`, the shared forge budget
   * included; issue #254), or another replica holds the sync lease and makes them.
   */
  lowBudget(): boolean {
    return this.syncedElsewhere() || this.c.k.sources.some((s) => s.lowBudget?.() === true);
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "sync": SyncUnit;
  }
}

export default controllerUnit({
  name: "sync",
  create: (c: Ctx) => new SyncUnit(c),
  steps: [
    { name: "sync", every: "tick", order: 10, run: (u) => u.syncStep() },
  ],
});
