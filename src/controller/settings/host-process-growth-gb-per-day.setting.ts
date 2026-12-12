// Design 05-alarms (host memory alarms): the daily growth of one process that raises host_process_memory before it reaches the limit.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "host_process_growth_gb_per_day",
  owner: "controller",
  type: "integer",
  default: 2,
  description: "Gigabytes a day one process may grow, over the last 24 hours, before the memory alarm names it.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
