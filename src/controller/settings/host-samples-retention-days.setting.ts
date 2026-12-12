// Design 05-alarms (host memory alarms): how long host samples are kept; the alarm step prunes older ones.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "host_samples_retention_days",
  owner: "controller",
  type: "integer",
  default: 7,
  description: "Days a host memory sample is kept before the alarm step deletes it.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
