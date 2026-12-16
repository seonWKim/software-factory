# Software factory: design index

Read this index, then only topics you touch. Add a line only for a new topic. "§5" means `05-*`.

## 1. Shape
- [shape](design/01-shape.md): shape.

## 2. Work item
- [item](design/02-work-item.md): one shape.
- [files](design/02-attachments.md): context.
- [task](design/02-tasks.md): `task add`.
- [add](design/02-tasks-quick-add.md): quick-add.
- [projects](design/02-tasks-projects.md): tasks.
- [build](design/02-tasks-build.md): Build this.
- [edit](design/02-tasks-edit.md): delete.
- [page](design/02-tasks-page.md): Tasks page.
- [calendar](design/02-tasks-calendar.md): sync.

## 3. Risk
- [risk](design/03-risk.md): tier.
- [main](design/03-main-checks.md): red main.

## 4. Agents
- [agents](design/04-agents.md): roles.
- [review](design/04-review.md): findings.
- [gate](design/04-gate-commands.md): commands.
- [inbox](design/04-app-requests.md): requests.
- [spec](design/04-spec-gate-commands.md): answers.
- [answers](design/04-spec-answers.md): `+paths`.
- [commands](design/04-chat-commands.md): commands.
- [chat](design/04-chat-agent.md): tools.
- [writes](design/04-chat-writes.md): writes.
- [turn](design/04-chat-turn.md): loop.
- [memory](design/04-chat-memory.md): memory.
- [status](design/04-chat-status.md): status.
- [list](design/04-chat-list.md): list.
- [eval](design/04-chat-eval.md): eval.
- [verdict](design/04-verdicts.md): `/verdict`.
- [issue](design/04-closing-source-issue.md): closing.
- [push](design/04-pre-push-gates.md): pre-push gates.
- [step](design/04-pre-push-agent-gates.md): agent.
- [merge](design/04-pre-push-merge-gates.md): merge.
- [tests](design/04-pre-push-tests.md): checks.
- [triage](design/04-triage.md): answer checks.
- [pins](design/04-triage-pins.md): pins.
- [checks](design/04-triage-checks.md): checks.
- [options](design/04-triage-decisions.md): options.
- [path](design/04-companions.md): companions.
- [split](design/04-split-specs.md): size.
- [goals](design/04-goal-splits.md): judge.
- [shots](design/04-screenshots.md): shots.

## 5. Coordination
- [claims](design/05-coordination.md): leases.
- [workers](design/05-dependencies.md): holds.
- [edges](design/05-depends-on.md): `Depends on:`.
- [cycles](design/05-coordinator.md): coordinator.
- [retries](design/05-restarts.md): stalls.
- [runs](design/05-run-failures.md): failures.
- [asks](design/05-restart-asks.md): for paths.
- [pauses](design/05-restart-pauses.md): claims.
- [alarms](design/05-alarms.md): repeats.
- [holds](design/05-alarm-holds.md): by alarms.
- [sandbox](design/05-sandbox.md): folders.
- [guards](design/05-tool-guards.md): writes.
- [pool](design/05-sandbox-pool.md): sandboxes.
- [conflict](design/05-merge-conflict.md): `/resolve`.
- [CI](design/05-ci-gate.md): gate.
- [sources](design/05-sources.md): intake, CLI.
- [local](design/05-local-items.md): items.
- [Slack](design/05-slack-intake.md): intake.
- [GitHub](design/05-github-sync.md): sync.
- [streams](design/05-stream-intake.md): intake.
- [sessions](design/05-interactive-sessions.md): interactive.
- [labels](design/05-status-labels.md): status.
- [standing](design/05-standing-approvals.md): asks.
- [desktop](design/05-computer-use.md): computer use.
- [browser](design/05-browser.md): headless.

## 6. Measurement
- [stats](design/06-measurement.md): feedback.
- [evals](design/06-skill-evals.md): skills.
- [tokens](design/06-token-budget.md): checkpoints.
- [spend](design/06-spend.md): per period.
- [totals](design/06-efficiency.md): efficiency.

## 7. Self-improvement
- [improve](design/07-self-improvement.md): self-change.
- [drafts](design/07-skill-drafts.md): of skills.
- [hot](design/07-conflict-hotspots.md): hotspots.
- [rules](design/07-learned-rules.md): learned.
- [report](design/07-improve-report.md): improve run.
- [UI](design/07-design-learnings.md): corrections.

## 8. Operations
- [logs](design/08-log-files.md): rotation.
- [plugins](design/08-plugins.md): registry.
- [update](design/08-self-update.md): drain.
- [settings](design/08-settings.md): layered.
- [keys](design/08-settable-keys.md): settable.
- [page](design/08-settings-page.md): Settings.
- [identity](design/08-permissions.md): limits.
- [owner](design/08-owner-check.md): one check.
- [one](design/08-enterprise.md): owner.
- [contexts](design/08-contexts.md): folders.
- [teardown](design/08-teardown.md): command.
- [retention](design/08-retention.md): daily pass.
- [activity](design/08-activity.md): events.
- [cleanup](design/08-cleanup.md): leftovers.
- [schedules](design/08-schedules.md): and runs.
- [actions](design/08-schedules-actions.md): schedules.
- [steps](design/08-automation.md): automation.
- [manage](design/08-schedules-manage.md): writes.
- [suggest](design/08-suggestions.md): suggestions.

## 9. Status page
- [status](design/09-status-page.md): page.
- [asks](design/09-needs-you.md): rank.
- [Health](design/09-health.md): panel.
- [app](design/09-dashboard-app.md): index.
- [shell](design/09-dashboard-shell.md): sidebar.
- [bar](design/09-dashboard-top-bar.md): top bar.
- [shared](design/09-dashboard-components.md): pieces.
- [dialogs](design/09-dashboard-dialogs.md): menus.
- [search](design/09-dashboard-search.md): `⌘K`.
- [API](design/09-dashboard-api.md): serving.
- [registry](design/09-api-registry.md): OpenAPI.
- [Activity](design/09-dashboard-activity.md): page.
- [my day](design/09-my-day.md): extension.
- [Runners](design/09-dashboard-runners.md): page.
- [Chat](design/09-dashboard-chat.md): page.
- [composer](design/09-dashboard-chat-composer.md): images.
- [replies](design/09-dashboard-chat-replies.md): Copy.
- [decision](design/09-dashboard-chat-decision.md): Needs you.
- [card](design/09-dashboard-chat-card.md): Chat Card.
- [Tasks](design/09-dashboard-tasks.md): list.
- [rows](design/09-dashboard-task-rows.md): `ItemRow`.
- [Needs](design/09-dashboard-tasks-needs.md): you.
- [add](design/09-dashboard-tasks-quick-add.md): Quick add.
- [Calendar](design/09-dashboard-tasks-calendar.md): page.
- [Schedules](design/09-dashboard-schedules.md): page.
- [Suggestions](design/09-dashboard-suggestions.md): page.
- [Projects](design/09-dashboard-tasks-projects.md): switcher.
- [Rules](design/09-dashboard-rules.md): page.
- [waiting](design/09-dashboard-rules-waiting.md): rule rows.
- [applied](design/09-dashboard-rules-applied.md): rules.
- [standing](design/09-dashboard-rules-standing.md): rules.
- [Proposals](design/09-dashboard-proposals.md): page.
- [Settings](design/09-dashboard-settings.md): page.
- [Plugins](design/09-dashboard-plugins.md): Integrations.
- [system](design/09-dashboard-system.md): Work.
- [Spend](design/09-dashboard-spend-data.md): Data.
- [workers](design/09-dashboard-workers.md): graph.
- [evals](design/09-dashboard-evals.md): page.
- [item](design/09-dashboard-item.md): page.
- [commands](design/09-dashboard-item-commands.md): of an item.
- [item](design/09-dashboard-decision-card.md): DecisionCard.
- [About](design/09-dashboard-item-about.md): item.
- [Runs](design/09-dashboard-item-runs.md): item.
- [Thread](design/09-dashboard-item-thread.md): item.
- [actions](design/09-dashboard-item-actions.md): item.
- [banner](design/09-status-banner.md): supervisor.
- [notices](design/09-notifications.md): owner.
- [Mac](design/09-desktop-app.md): app.
- [brand](design/09-brand-and-tokens.md): tokens.
- [controls](design/09-controls.md): Button, Tabs.
- [audit](design/09-dashboard-complexity.md): of pages.

## 10. Events
- [events](design/10-event-driven.md): tables.
- [queue](design/10-merge-queue.md): merges.
- [bus](design/10-event-bus.md): sql.
- [outbound](design/10-event-outbound.md): delivery.

## 11. Packs, ledger
- [packs](design/11-packs.md): layers.
- [import](design/11-plugin-import.md): `plugins import`.
- [page](design/11-import-page.md): import dialog.
- [ledger](design/11-signal-ledger.md): signals.

## 12. Channels
- [channels](design/12-notification-channels.md): picker.

<!-- @companion-of docs/design/**: a new design topic file needs its index line -->
