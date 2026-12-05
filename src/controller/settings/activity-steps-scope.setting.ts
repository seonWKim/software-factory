// Design 08-activity (phase 1 of 3 of local-task-tk_3d9a04e5): where activity.steps stores page steps. `listed` (the
// default) stores a step only on a host on activity.steps_hosts; `all` stores one on any host the skip list and a
// non-empty allow list let through. Owner only (OWNER_KEYS). The intake answer carries it as `steps_scope`.

import { defineSetting } from "../../shared/setting.js";

/** The scopes: every host the host lists let through, or only the opted-in hosts. */
export const STEPS_SCOPES = ["all", "listed"] as const;
export type StepsScope = (typeof STEPS_SCOPES)[number];

/** The stored scope; anything but `all` or `listed` throws. */
export function parseStepsScope(value: unknown): StepsScope {
  if (!(STEPS_SCOPES as readonly unknown[]).includes(value)) throw new Error('activity.steps_scope must be "all" or "listed"');
  return value as StepsScope;
}

export default defineSetting<StepsScope>({
  key: "activity.steps_scope",
  owner: "controller",
  type: "enum",
  default: "listed",
  description: "Where page steps are stored: all (any host the skip and allow lists let through) or listed hosts.",
  applies: "the next step a source posts",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
