// Design 05-alarms (host memory alarms): how many samples in a row over the swap limit raise host_swap, so one spike does not.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "host_swap_samples",
  owner: "controller",
  type: "integer",
  default: 3,
  description: "Host samples in a row (one per 10 minutes) over the swap limit that raise the swap alarm.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
