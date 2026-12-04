// Design 08-schedules-actions (phase 2 of 3 of local-task-tk_022dfa9e): the most suggestions one run of a suggest
// schedule writes (the action reads it on each run). Settable at runtime (`factory settings set`, POST /api/v1/settings).

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "suggestions_max_per_run",
  owner: "controller",
  type: "integer",
  default: 5,
  description: "The most suggestions one run of a suggest schedule writes.",
  applies: "the next run of a suggest schedule",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
