// The unregistered /api/v1 paths (design 09-api-registry): hand-written routes and page paths no capability declares,
// as the architecture test's scan writes them (a template's `${…}` is `:param`). The ratchet: a path the scan finds
// must be here, and the list may not grow past CEILING. A path that moves into the registry leaves the list, and
// CEILING falls with it. The feature map reads this list to report what is built but not declared.

export const UNREGISTERED: readonly string[] = [
  "/api/v1/agents/stop", "/api/v1/alarms/dismiss", "/api/v1/attachments", "/api/v1/calendar",
  "/api/v1/calendar/connect", "/api/v1/calendar/disconnect", "/api/v1/calendar/events",
  "/api/v1/calendar/local-events", "/api/v1/calendar/local-events/delete", "/api/v1/calendar/local-events/edit",
  "/api/v1/calendar/sync", "/api/v1/data/ask", "/api/v1/data/autonomy", "/api/v1/data/tables",
  "/api/v1/data/tables/:param", "/api/v1/evals", "/api/v1/evals/write", "/api/v1/failures", "/api/v1/health",
  "/api/v1/improve/run", "/api/v1/items/:param", "/api/v1/items/:param/changes", "/api/v1/items/:param/commands",
  "/api/v1/items/:param/merge-check/recheck", "/api/v1/items/:param/runs/:param/transcript", "/api/v1/items/graph",
  "/api/v1/migrate", "/api/v1/model-credential", "/api/v1/notices", "/api/v1/overview", "/api/v1/packs/approvals",
  "/api/v1/pauses", "/api/v1/pauses/resume", "/api/v1/plugins", "/api/v1/plugins/import", "/api/v1/projects",
  "/api/v1/projects/delete", "/api/v1/projects/files/read", "/api/v1/projects/files/tree",
  "/api/v1/projects/files/write", "/api/v1/projects/folder", "/api/v1/proposals", "/api/v1/proposals/verdict",
  "/api/v1/queue", "/api/v1/routines", "/api/v1/rules", "/api/v1/rules/edit", "/api/v1/rules/entry",
  "/api/v1/rules/pushbacks/dismiss", "/api/v1/rules/skill-verdict", "/api/v1/rules/verdict", "/api/v1/runs",
  "/api/v1/screenshot", "/api/v1/session", "/api/v1/settings", "/api/v1/settings/capabilities", "/api/v1/spend",
  "/api/v1/standing", "/api/v1/supervisor", "/api/v1/tasks/:param", "/api/v1/tasks/body",
  "/api/v1/tasks/build", "/api/v1/tasks/create", "/api/v1/tasks/delete", "/api/v1/tasks/done", "/api/v1/tasks/edit",
  "/api/v1/tasks/preview", "/api/v1/tasks/project", "/api/v1/tasks/reopen", "/api/v1/tasks/sub",
  "/api/v1/unreviewed-merges", "/api/v1/workers",
];
export const CEILING = 72;
