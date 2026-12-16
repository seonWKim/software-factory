// Settable at runtime (`factory settings set stall_minutes <n>`).

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "stall_minutes",
  owner: "worker",
  type: "integer",
  default: 20,
  description: "Minutes a run may go with no model output before the alarm check counts it as stalled.",
  applies: "the next alarm check",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
