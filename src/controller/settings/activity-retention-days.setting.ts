// Design 08-activity (phase 1 of 2 of local-task-tk_eae21a62): how long activity events are kept; the controller's
// daily retention pass deletes older ones. Changes by a reviewed PR to factory.config.json only (`activity.retention_days`).

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "activity.retention_days",
  owner: "controller",
  type: "integer",
  default: 30,
  description: "Days an activity event is kept before the daily retention pass deletes it; 0 keeps every event.",
  applies: null,
  direction: "free",
  changed_by: "review",
  scope: "global",
});
