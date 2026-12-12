/** Old page paths and where they lead now (the empty path, where the app opens, is the Chat page's start screen; Work became the Tasks page's Work tab; Queue became its Queued filter; Spend, Failures and Runners became sections of Health's tabs; Activity became Health's Activity tab; Workers became the timeline and graph of Health's Runs tab; Routines and Schedules became the Calendar page's Schedules tab). */
export const REDIRECTS: Readonly<Record<string, string>> = {
  "": "chat",
  items: "tasks?tab=work",
  queue: "tasks?tab=work&state=queued",
  spend: "health?tab=spend",
  failures: "health?tab=failures",
  runners: "health?tab=runners",
  workers: "health?tab=runs",
  activity: "health?tab=activity",
  routines: "calendar?tab=schedules",
  schedules: "calendar?tab=schedules",
  suggestions: "plugins?tab=suggestions",
};
