// Design 05-alarms (host memory alarms): the resident memory one process may hold before host_process_memory fires.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "host_process_limit_gb",
  owner: "controller",
  type: "integer",
  default: 8,
  description: "Gigabytes of resident memory one process may hold before the memory alarm names it.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
