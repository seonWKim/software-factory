// Recorded steps held for the owner's Confirm (design 08-schedules-actions, local-task-tk_e51d0a15): a sibling of the
// routines unit, as held-writes.ts is of the commands unit. Accept on a routine suggestion that lists recorded steps
// (phase 1), and each due occurrence of an automation schedule (phase 2, through the schedule route's card port that
// compose binds), store the steps as one held write (controller_held_writes) and post one confirm card; nothing runs
// until the owner answers the card through automation.run (src/api/capabilities/automation.ts).

import { AUTOMATION_COMMAND, type AutomationChat, type AutomationStep, confirmCard, stepsOfArgs } from "../../../shared/step-browser.js";
import type { Ctx } from "../context.js";

type Deps = Pick<Ctx["k"]["d"], "store" | "log" | "scanner">;
type Held = NonNullable<Awaited<ReturnType<Deps["store"]["getHeldWrite"]>>>;

/** The actor of an occurrence's held write: the schedule job, never a person. */
const SCHEDULER = "system:schedule" as Held["actor"];

/**
 * The steps, in order, as one held write (`automation run`, keyed `key`, one JSON step per argument), then one confirm
 * card (keyed by the held write) to the owner's `chat`. The card's text is egress-scanned (G5) first: a finding stores
 * nothing. A chat that is down is logged; the held write stays pending to answer. Safe to run twice: the key holds one
 * write, the card posts once. The held write and whether the card posted, or why nothing was stored.
 */
async function holdAndPost(d: Deps, chat: AutomationChat, a: { key: string; steps: readonly AutomationStep[]; title: string; actor: Held["actor"] }): Promise<{ write: Held; posted: boolean } | { refuse: string }> {
  const args = a.steps.map((step) => JSON.stringify(step));
  if (!(await d.scanner.scan("comment", confirmCard({ id: "", args }, a.title).text)).clean) return { refuse: "the steps were withheld by the egress scan" };
  const { write } = await d.store.holdWrite({ key: a.key, command: AUTOMATION_COMMAND, args, actor: a.actor, mode: "ask_all" });
  const posted = await chat.post(confirmCard(write, a.title)).then(() => true, (e: unknown) => {
    d.log.warn("the confirm card was not posted: the owner's chat is down", { held_write: write.id, error: String(e) });
    return false;
  });
  return { write, posted };
}

/**
 * Accept on a routine suggestion with recorded steps: the steps as one held write keyed by the suggestion, which the
 * suggestion's accept points to; no item is filed and no step runs. Then its confirm card, with Confirm, Save as task,
 * Save as schedule and Cancel on automation.run. Null, or why not.
 */
export async function holdAutomation(c: Ctx, chat: AutomationChat, a: { suggestion_id: string; steps: readonly AutomationStep[]; title: string; by: string }): Promise<string | null> {
  const held = await holdAndPost(c.k.d, chat, { key: `automation:${a.suggestion_id}`, steps: a.steps, title: a.title, actor: a.by as Held["actor"] });
  if ("refuse" in held) return "the suggestion's steps were withheld by the egress scan";
  await c.k.d.store.decideRoutineSuggestion(a.suggestion_id, { to: "accepted", by: a.by, filed_ref: held.write.id });
  c.k.d.log.info("routine suggestion accepted as stored steps", { suggestion_id: a.suggestion_id, held_write: held.write.id, steps: a.steps.length });
  return null;
}

/**
 * One due occurrence of an automation schedule (the card port of plugins/automation/): its stored steps as one pending
 * held write keyed `automation:<occurrence_id>`, actor the system schedule, then its confirm card. Runs no step: each
 * occurrence waits for its own Confirm. Refused when the settings hold no step.
 */
export async function holdOccurrenceAutomation(d: Deps, chat: AutomationChat, o: { occurrence_id: string; title: string; steps: readonly unknown[] }): Promise<{ held_write: string; posted: boolean } | { refuse: string }> {
  const steps = stepsOfArgs(o.steps.map((s) => JSON.stringify(s) ?? ""));
  if (steps.length === 0) return { refuse: "the schedule holds no steps" };
  const held = await holdAndPost(d, chat, { key: `automation:${o.occurrence_id}`, steps, title: o.title, actor: SCHEDULER });
  if ("refuse" in held) return held;
  d.log.info("automation occurrence held for Confirm", { occurrence_id: o.occurrence_id, held_write: held.write.id, steps: steps.length, posted: held.posted });
  return { held_write: held.write.id, posted: held.posted };
}
