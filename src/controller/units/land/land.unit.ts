// Lands hand-built branches through the merge queue (design 10-event-driven, the merge queue). `factory land <branch>`
// (src/ui/land-api.ts) stores one local item per branch head with the owner's `land_requested` and queues its review
// (review first, the approved decision of wi_7f6caf83). Once that review passed (the checks gate's `review_passed`: the
// item waits for its merge), this unit takes the item into the queue as the owner's merge, through the local merge's
// own gate (`mergeLocal`: the owner check, the conflict probe, `merge-queue.enter`), so a hand-built change gets the
// same review, merge check and batch as any item, and a direct push to main is not needed. It owns no state: the item
// is its request, and once it has an entry (merge_queued) it is no longer found.
//
// Safe to run twice: `mergeLocal` is keyed on the branch head, so the same head is the same queue entry. A refusal is
// posted once on the item (keyed), and an item that carries one is left for the owner's `factory merge <id>`.

import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";
import { LAND_REQUESTED } from "./land-request.js";

/** How many waiting items one tick looks at. */
const LAND_BATCH = 50;
/** The reason the checks gate writes when a review passed and the item waits for its merge. */
const REVIEW_PASSED = "review_passed";
/** The prefix of the thread marker of a posted refusal (src/controller/units/local-merge: `<!-- factory:refused:<key> -->`). */
const REFUSED_MARKER = "<!-- factory:refused:";

/** Enters the items `factory land` stored into the merge queue once their review passed. */
export class LandUnit {
  constructor(private readonly c: Ctx) {}

  /** One pass over the items waiting for a merge that `factory land` stored and a review passed; each is handed to the local merge. */
  async landStep(): Promise<void> {
    const reader = this.c.k.reader;
    for (const it of await reader.listWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", limit: LAND_BATCH })) {
      // A branch item with no PR, landed by a person, whose review passed since.
      if (it.head_branch === null || it.change_ref !== null) continue;
      const changes = await reader.listStateChanges(it.id);
      const at = changes.findLastIndex((c) => c.reason === LAND_REQUESTED && c.actor.kind === "user");
      if (at < 0 || !changes.slice(at + 1).some((c) => c.reason === REVIEW_PASSED)) continue;
      const land = changes[at]!;
      if (land.actor.kind !== "user") continue;
      // Refused once already (a conflict that appeared since, a stopped item): the owner decides, with `factory merge <id>`.
      if ((await reader.listItemMessages(it.id)).some((m) => m.marker.startsWith(REFUSED_MARKER))) continue;
      const head = typeof land.detail?.head_sha === "string" ? land.detail.head_sha : it.last_head_sha ?? "";
      const subject = land.actor.id.startsWith("local:") ? land.actor.id.slice("local:".length) : land.actor.id;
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
