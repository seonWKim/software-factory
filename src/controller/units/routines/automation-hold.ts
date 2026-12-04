// Accept on a routine suggestion that lists recorded steps (design 08-schedules-actions, phase 1 of
// local-task-tk_e51d0a15): a sibling of the routines unit, as held-writes.ts is of the commands unit. It stores the
// steps as one held write (controller_held_writes) and posts one confirm card; nothing runs until the owner answers
// the card through automation.run (src/api/capabilities/automation.ts).

import { AUTOMATION_COMMAND, type AutomationChat, type AutomationStep, confirmCard } from "../../../shared/step-browser.js";
import type { Ctx } from "../context.js";

type Held = NonNullable<Awaited<ReturnType<Ctx["k"]["d"]["store"]["getHeldWrite"]>>>;

/**
 * The steps, in order, as one held write (`automation run`, keyed by the suggestion, one JSON step per argument) that
 * the suggestion's accept points to; no item is filed and no step runs. Then one confirm card (keyed by the held write)
 * to the owner's `chat`: its steps in order, and Confirm, Save as task and Cancel on automation.run. The card's text is
 * egress-scanned (G5) first: a finding stores nothing. A chat that is down is logged; the held write stays to answer.
 * Safe to run twice: the key holds one write, the accept applies once, the card posts once. Null, or why not.
 */
export async function holdAutomation(c: Ctx, chat: AutomationChat, a: { suggestion_id: string; steps: readonly AutomationStep[]; title: string; by: string }): Promise<string | null> {
  const { store, log, scanner } = c.k.d, args = a.steps.map((step) => JSON.stringify(step));
  if (!(await scanner.scan("comment", confirmCard({ id: "", args }, a.title).text)).clean) return "the suggestion's steps were withheld by the egress scan";
  const actor = a.by as Held["actor"];
  const { write } = await store.holdWrite({ key: `automation:${a.suggestion_id}`, command: AUTOMATION_COMMAND, args, actor, mode: "ask_all" });
  await store.decideRoutineSuggestion(a.suggestion_id, { to: "accepted", by: a.by, filed_ref: write.id });
  log.info("routine suggestion accepted as stored steps", { suggestion_id: a.suggestion_id, held_write: write.id, steps: a.steps.length });
  await chat.post(confirmCard(write, a.title)).catch((e: unknown) => log.warn("the confirm card was not posted: the owner's chat is down", { held_write: write.id, error: String(e) }));
  return null;
}
