# 9. Status page: dashboard app

This file is an index. Each dashboard page keeps its decisions in its own topic file, so a UI change edits only the file for the page it touches. Each topic file states its current decision first and links its replaced decisions in `history/`.

- [09-dashboard-shell.md](09-dashboard-shell.md): sidebar, top bar, theme, mode, menu names.
- [09-dashboard-top-bar.md](09-dashboard-top-bar.md): the top bar: mode, Stop all agents, More menu, update note.
- [09-dashboard-components.md](09-dashboard-components.md): shared page pieces, dialogs, plain words, `t()`, the i18n catalog.
- [09-dashboard-dialogs.md](09-dashboard-dialogs.md): menus, dialogs, disclosures, popovers, toasts.
- [09-dashboard-search.md](09-dashboard-search.md): the `⌘K` search, the `?` help.
- [09-dashboard-api.md](09-dashboard-api.md): JSON API, serving `/app/`, build stamp, responsive check.
- [09-dashboard-activity.md](09-dashboard-activity.md): the Activity page.
- [09-dashboard-runners.md](09-dashboard-runners.md): the Runners page, Migrate now, Start and Restart now.
- [09-dashboard-tasks.md](09-dashboard-tasks.md): the Tasks list, row.
- [09-dashboard-task-rows.md](09-dashboard-task-rows.md): `ItemRow` and the parts of a Tasks or Work row.
- [09-dashboard-tasks-needs.md](09-dashboard-tasks-needs.md): Needs you, claim pauses, alarms, Factory work.
- [09-dashboard-tasks-quick-add.md](09-dashboard-tasks-quick-add.md): Tasks quick add and its preview.
- [09-dashboard-tasks-calendar.md](09-dashboard-tasks-calendar.md): the Calendar page.
- [09-dashboard-suggestions.md](09-dashboard-suggestions.md): the Suggestions page.
- [09-dashboard-schedules.md](09-dashboard-schedules.md): the Schedules page.
- [09-dashboard-tasks-projects.md](09-dashboard-tasks-projects.md): the Project switcher and projects.
- [09-dashboard-rules.md](09-dashboard-rules.md): the Rules page.
- [09-dashboard-rules-waiting.md](09-dashboard-rules-waiting.md): the Rules page's waiting rows and verdicts.
- [09-dashboard-rules-applied.md](09-dashboard-rules-applied.md): the Rules page's applied rules, Suggest, Retire.
- [09-dashboard-rules-standing.md](09-dashboard-rules-standing.md): the Rules page's standing rules and Auto-approve dialog.
- [09-dashboard-settings.md](09-dashboard-settings.md): the Settings and Plugins pages.
- [09-dashboard-plugins.md](09-dashboard-plugins.md): the Plugins page, Settings > Integrations.
- [09-dashboard-system.md](09-dashboard-system.md): the Work tree, Workers, Failures, Spend and Data pages.
- [09-dashboard-spend-data.md](09-dashboard-spend-data.md): the Spend and Data pages.
- [09-dashboard-workers.md](09-dashboard-workers.md): the Workers page: run timeline and dependency graph.
- [09-dashboard-evals.md](09-dashboard-evals.md): the evals page of a skill: Trend, Grid, Compare.
- [09-dashboard-item.md](09-dashboard-item.md): the item page.
- [09-dashboard-item-commands.md](09-dashboard-item-commands.md): item commands, dialogs, Merge button.
- [09-dashboard-decision-card.md](09-dashboard-decision-card.md): the DecisionCard, its spec panel and approve confirm.
