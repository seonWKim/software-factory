// Design 05-alarms (host memory alarms): the swap share above which a sample counts toward the host_swap alarm.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "host_swap_limit_pct",
  owner: "controller",
  type: "integer",
  default: 50,
  description: "Percent of swap in use above which a host sample counts toward the swap alarm.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
