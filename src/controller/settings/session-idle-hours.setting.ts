// Design 05-alarms (idle session): how long an interactive session may hold queued runs with no new commit before session_idle alerts.

import { defineSetting } from "../../shared/setting.js";

export default defineSetting({
  key: "session_idle_hours",
  owner: "controller",
  type: "integer",
  default: 2,
  description: "Hours an interactive session may hold queued runs with no new commit before the idle-session alarm.",
  applies: "the next alarm step (each poll)",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
