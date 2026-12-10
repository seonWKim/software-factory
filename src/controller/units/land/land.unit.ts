// Lands hand-built branches through the merge queue (design 10-event-driven, the merge queue). `factory land <branch>`
// (src/ui/land-api.ts) stores one local item per branch head, waiting for its merge, whose newest state change is the
// owner's `land_requested`. This unit takes each such item into the queue as that owner's merge, through the local
// merge's own gate (`mergeLocal`: the owner check, the conflict probe, `merge-queue.enter`), so a hand-built change gets
// the same merge check and batch as any item, and a direct push to main is not needed. It owns no state: the item is
// its request, and once it has an entry (merge_queued) it is no longer found.
//
// Safe to run twice: `mergeLocal` is keyed on the branch head, so the same head is the same queue entry. A refusal is
// posted once on the item (keyed), and an item that carries one is left for the owner's `factory merge <id>`.

import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

/** The reason of the state change `factory land` writes (src/ui/land-api.ts LAND_REQUESTED; tests/land.test.ts checks they agree). */
export const LAND_REQUESTED = "land_requested";
/** How many waiting items one tick looks at. */
const LAND_BATCH = 50;
/** The prefix of the thread marker of a posted refusal (src/controller/units/local-merge: `<!-- factory:refused:<key> -->`). */
const REFUSED_MARKER = "<!-- factory:refused:";

/** Enters the items `factory land` stored into the merge queue. */
export class LandUnit {
  constructor(private readonly c: Ctx) {}

  /** One pass over the items waiting for a merge that `factory land` stored; each is handed to the local merge. */
  async landStep(): Promise<void> {
    const reader = this.c.k.reader;
    for (const it of await reader.listWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", limit: LAND_BATCH })) {
      // A branch item with no PR, newest change the owner's land request.
      if (it.head_branch === null || it.change_ref !== null) continue;
      const last = (await reader.listStateChanges(it.id)).at(-1);
      if (last?.reason !== LAND_REQUESTED || last.actor.kind !== "user") continue;
      // Refused once already (a conflict that appeared since, a stopped item): the owner decides, with `factory merge <id>`.
      if ((await reader.listItemMessages(it.id)).some((m) => m.marker.startsWith(REFUSED_MARKER))) continue;
      const head = typeof last.detail?.head_sha === "string" ? last.detail.head_sha : it.last_head_sha ?? "";
      const subject = last.actor.id.startsWith("local:") ? last.actor.id.slice("local:".length) : last.actor.id;
      await this.c.unit("local-merge").mergeLocal(it.id, { provider: "local", subject }, `land:${it.id}:${head}`, { land: true, head_sha: head });
    }
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "land": LandUnit;
  }
}

export default controllerUnit({
  name: "land",
  create: (c: Ctx) => new LandUnit(c),
  steps: [
    { name: "land requests", every: "tick", order: 92, run: (u) => u.landStep() },
  ],
});
