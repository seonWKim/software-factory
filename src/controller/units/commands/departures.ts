// The owner's yes to a builder's departures from the spec (design 04-review): `/approve` on an item the review stopped
// with `departure_unanswered`. The no is `/revise`, the PR feedback path (pr-feedback.ts).

import type { Ctx } from "../context.js";
import type { CommandEvent } from "../support.js";
import type { Actor, StateChangeDetail, WorkItem } from "../../../shared/types.js";
import { prNumber } from "../../../shared/change-ref.js";
import { unansweredDepartures } from "../../../shared/commands.js";
import { waitsOnDeparture } from "../../../shared/phase.js";
import { OWNER_NOTE } from "./note.js";

/** The state change reason of the `/approve` that answers them; not a spec approval and never a merge approval. */
export const DEPARTURES_APPROVED = "departures_approved";

/**
 * `/approve` on departures: the owner's own note, then each unanswered departure, stored as an owner note (which the
 * review's "Notes from the approver" reads), then the block lifted with one review run at the same head. Each step is
 * its own conditional update that a repeat finds done, so a second worker, a second delivery or a stop half way leaves
 * each note and the run once; the item stays blocked until the last one. Undefined: not such an approval.
 */
export async function approveDepartures(
  c: Ctx, it: WorkItem, e: CommandEvent, actor: Extract<Actor, { kind: "user" }>, note: string | null, paths: readonly string[], tag: StateChangeDetail | null,
): Promise<string | null | undefined> {
  if (e.kind !== "spec_approved") return undefined;
  const changes = (id: WorkItem["id"]) => c.k.reader.listStateChanges(id);
  if (!waitsOnDeparture(it)) return (await changes(it.id)).some((x) => x.reason === DEPARTURES_APPROVED && x.detail?.comment_id === e.comment_id) ? null : undefined;
  if (paths.length > 0) return "the item waits for your yes to a departure from the spec, and `+paths` does not apply to that; reply `/approve` without it";
  const open = unansweredDepartures(await c.k.reader.listRuns(it.id), await changes(it.id));
  const notes = [...(note ? [{ note }] : []), ...open.map((d) => ({ note: d.text, departure: d.id }))];
  for (const n of notes) {
    await c.unit("transitions").decide(it.id, async (x) => {
      const done = (await changes(x.id)).some((s) => s.reason === OWNER_NOTE && ("departure" in n ? s.detail?.departure === n.departure : s.detail?.comment_id === e.comment_id && s.detail.departure === undefined));
      return done || !waitsOnDeparture(x) ? null : { patch: {}, actor, reason: OWNER_NOTE, detail: { comment_id: e.comment_id, ...n } };
    });
  }
  return c.unit("transitions").decide(it.id, async (x) => {
    if (!waitsOnDeparture(x)) return null;
    // A note a conflict kept out: the block stays, so no departure is let through without its stored yes.
    if (unansweredDepartures(await c.k.reader.listRuns(x.id), await changes(x.id)).length > 0) return { refuse: "a departure's yes could not be stored; reply `/approve` again" };
    const input = { ...(await c.unit("checks-gate").reviewInput(prNumber(x), x.id)), rereview: true as const };
    return {
      patch: { blocked_on: "none", blocked_reason: null }, actor, reason: DEPARTURES_APPROVED, detail: { ...tag, comment_id: e.comment_id, departures: open.length },
      enqueue: { kind: "review", idempotency_key: `${x.id}:review:departures:${x.version}`, input },
    };
  });
}
