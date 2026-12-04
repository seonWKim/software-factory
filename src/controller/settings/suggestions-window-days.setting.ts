// Design 08-schedules-actions (phase 2 of 3 of local-task-tk_022dfa9e): how many days of activity events, counted
// back from its slot, one run of a suggest schedule reads (the action reads it on each run). Settable at runtime
// (`factory settings set`, POST /api/v1/settings).

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "suggestions_window_days",
  owner: "controller",
  type: "integer",
  default: 7,
  description: "Days of activity events, counted back from its slot, one run of a suggest schedule reads.",
  applies: "the next run of a suggest schedule",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
