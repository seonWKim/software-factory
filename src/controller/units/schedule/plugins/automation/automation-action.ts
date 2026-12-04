// The automation action (design 08-schedules-actions, phase 2 of local-task-tk_e51d0a15): a schedule stored only by a
// confirm card's Save as schedule, its recorded steps in its settings (`steps`). Each fired occurrence holds those
// steps as one pending held write keyed on the occurrence and posts their confirm card through the card port compose
// binds; it runs no step and calls no model. Each occurrence's card waits for its own Confirm (automation.run). With
// the owner's chat down the card is logged and the held write stays pending, so the run still ends normally.

import type { AutomationCard, ScheduleActionRoute } from "../ports.js";

/** The automation route over the card port `card`. */
export const automationAction = (card: AutomationCard): ScheduleActionRoute => async (schedule, _occurrence_at, ports) => {
  const steps = Array.isArray(schedule.settings.steps) ? (schedule.settings.steps as readonly unknown[]) : [];
  const held = await card({ occurrence_id: ports.occurrence_id, title: schedule.title, steps });
  const output = "refuse" in held
    ? `nothing held: ${held.refuse}`
    : `held ${held.held_write} for Confirm; ${held.posted ? "its confirm card posted" : "its confirm card is not posted: the owner's chat is down"}`;
  await ports.record({ output, tokens: 0, cost_usd: null });
  if ("refuse" in held) throw new Error(output);
};
