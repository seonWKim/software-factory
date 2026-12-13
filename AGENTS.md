# software-factory

A software factory for one owner: agents take work items (local tasks, GitHub issues, Slack threads) through triage → implement → review → human gate. Built by hand to a minimal version, then built further by itself.

## North star

A self-evolving personal factory for one person. It:

- **follows its owner's everyday life**: calendar, tasks, notes, conversations;
- **keeps improving how they work**: their process, not only its own code;
- **gives them useful tools**: computer use, the browser, integrations;
- **does it through a slick experience**: recording their day takes almost no effort, and what needs them comes to them;
- **reads the contexts its owner points it at**: user-defined context folders such as a knowledge base, chosen in config.

It builds and improves itself to do all of this better. Weigh every change against it: does it make the factory better at following and helping its owner, nicer to use, or better at improving itself? When two choices are otherwise equal, pick the one that serves this.

## Where things are

| File | What |
|---|---|
| `ARCHITECTURE.md` | Every component as a box, every connection labelled by how it talks |
| `docs/architecture.md` | Layers, control plane vs agent plane, process flow, scaling rules |
| `docs/design.md` | Index of the design: one line per topic file in `docs/design/` |
| `docs/plugins.md` | Index of each interface's plugins; `docs/plugins/<interface>.md` gives config, secrets and how to switch back; guards cannot be disabled |
| `SET_UP.md`, `docs/setup.md`, `docs/slack-setup.md` | One-time setup (`npm run setup`), where secrets live (`~/.config/software-factory/.env`), the Slack app (`scripts/slack-app.sh`) |

Read an index first, then only the topic files your change touches. A topic file states its current decision first; older decisions are in `docs/design/history/<topic>.md`, which you read only when a spec names it.

## Principles

- Local first: with no external plugin selected, the factory still does intake, specs, commands, branches, review and merge. GitHub, Slack and Jira are sync plugins: a local action never waits on them, and their outage or rate limit never stops local work.
- One owner, many workers: identity comes from git `user.email`, then the OS user, then `anonymous`. Build nothing whose only reason is another person (roles, grants, user tables, shared budgets). Keep everything whose reason is another process: claims, leases, fencing, conditional updates, idempotent handlers, bus partitions (`docs/design/08-enterprise.md`).
- Safe across workers: no in-process state another worker needs. Every state transition is a conditional update in the store, and every handler is safe to run twice. New states go into `blocked_on` / `blocked_reason` / `close_reason` before a new `stage`.
- Extensible structure (owner, 2026-12-06): new behaviour is a new file found by a registry, not another edit to a shared hub such as `src/compose.ts`.
- Few external calls: batch, cache, use conditional requests and cursors. No remote read when the stored copy is enough; no bursts of writes through a shared account.
- Heavy tests on a schedule: the full suite runs periodically against main. `npm run check:responsive` runs at merge (`repo.ui_check`), not in the agent sandbox, which cannot start Chrome.

## Rules for code

- Interfaces: every infrastructure dependency (store, sandbox, secrets, storage, search, auth, model, agent runner), every environment difference (local vs cloud) and everything a test must fake (time → `Clock`) sits behind an interface with a local implementation first. Implementations are chosen by name in `factory.config.json` and built only through `src/plugins.ts`; only a new interface edits it. No vendor SDK call outside its implementation.
- Secrets: agents never read secrets; only tools do (`docs/architecture.md` §5, guards G1–G6). Credentials never appear in prompts, agent environments, logs, the store or the repository.
- IDs: store user and agent IDs, never display names.
- Headless first: a feature is declared as an API capability first, once (`src/api/`, `docs/design/09-api-registry.md`), and the dashboard, chat and CLI call that API. Page-only or CLI-only behaviour and hand-written routes count as gaps.
- Design changes: in the same change, update the topic file `docs/design/<topic>.md` that holds the decision: the new decision first, the replaced one as a line in `docs/design/history/<topic>.md`, which its History heading links. Say which decision changed. `docs/design.md` gets a line only for a new topic file. When a topic file nears its 30,000-byte cap, move a whole section to its own topic file instead of squeezing words out of old decisions.
- Keep it small: leave every change as small and clear as you found it. Delete what you replace (no dead code, unused exports, old paths). Reuse an existing helper, type or plugin before adding one; duplicated in three places, extract it. Deprecate a replaced feature in its topic file with a removal plan, then remove it. A new setting, state or code path needs a reason in its topic file.
- Factory feature or local tool? If a factory user on another project would gain from it, it is a factory feature, built through the factory. If it only helps develop this repository, it is a Claude Code agent or skill under `.claude/` or a script under `scripts/`.

## Companion annotations

A registry or wiring file that a feature must also change carries one comment line: `@companion-of <glob or kind>: <what to add here>`. A token with `/` or `*` is a glob over tracked paths: the file is a companion of each changed file it matches. Any other token is a kind (lowercase words with hyphens): the file is a companion when triage names the kind in `change_kinds`. Triage adds the file to `allowed_paths`; a gate file still waits for the owner's merge. `path_companions` in `factory.config.json` is deprecated. Design: `docs/design/04-companions.md`.

## UI changes

A change to `web/` reads `design-system/components.md`, `patterns.md`, `writing.md` (also for text the server writes for a page) and the last 40 active lines of `design-system/learnings.md` (skip a line a later `supersedes` line names). It composes from `web/src/components/ui/` and follows `design-system/dx.md` for build steps, checks and the PR checklist. Design tokens: `design-system/tokens.json` is the source; `web/src/tokens.css` is generated (`npm run build:tokens`, design `09-brand-and-tokens.md`).

It edits only the page's own design file: `docs/design/09-dashboard-<page>.md` and its history file (the item page: `09-dashboard-item.md` and its `-about`, `-runs`, `-thread`, `-actions` files; the sidebar: `09-dashboard-shell.md`; the top bar: `09-dashboard-top-bar.md`; shared components: `09-dashboard-components.md`; menus and dialogs: `09-dashboard-dialogs.md`). `09-dashboard-app.md` is an index: no decisions in it.

## Rules for agents working on this repo

These add to the generic prompts in `prompts/`.

- Dependencies: already installed, and the sandbox has no network: never run `npm install`, `npm ci`, or `npx` for a package that is not installed.
- Migration table lists: when the allowed paths hold a migration, you may also edit the table-name list lines (and only those) in `tests/store-contract.test.ts` (`DOMAIN_TABLES`) and `src/state/migrations/20261109T0900-state-drop-legacy-tables.migration.ts` (`RETIRED`), without asking (design 04-pre-push-gates).
- Generated files are regenerated on a conflict, never hand-merged: for `docs/settings.md` or `docs/settings/`, run `npm run settings:catalog`.
- Merge conflicts in `docs/design.md`, `docs/design/*.md`, `docs/plugins/*.md` and `SET_UP.md`: keep both sides' sections. If both added a current decision at the top of a topic file, put them newest first by decision date. If both edited the same paragraph, combine the edits into one, keeping both sides' History lines.
