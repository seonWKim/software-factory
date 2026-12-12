---
name: ux-audit
description: Deep, on-demand UI/UX/DX audit of a running Gongbang dashboard as a professional reviewer. Measures uniformity across pages, responsive layout (sizes x themes), design-system adoption in code, performance and agent-readability, and writes a self-contained FEEDBACK.md with prioritized fixes; optionally files the findings as software-factory tasks. Use when asked to "review the UI/UX", "audit the design system", "check uniformity/responsiveness", or before a design push. Local development process, not a factory feature.
---

# UI/UX/DX audit

The deep version of the daily `gongbang-designer` and `ui-reviewer` agents (`.claude/agents/`): one pass over the whole dashboard, measured, written up as one report. Those agents' rules still apply; this adds the method and the report shape. `design-system/` wins over the outside guides named below (paths under `design-system/skills/`).

**Inputs:** the dashboard URL (default `http://127.0.0.1:4310/app/`), the product goals to judge against (default below), the output file (default `FEEDBACK.md` at the repo root), and whether to file tasks.

**Default product goals:** (1) professionals running agents at scale, (2) local, long-running, many kinds of tasks, (3) intuitive for humans and agents.

**Safety:** GET only on a real factory. Never press a button that sends a command, merge, setting, mode or resume on 4310. Clicking is fine on a sandbox or a project instance the user said you own.

## Steps

1. **Version and scope.** Record the running revision (`curl -s <base>/../api/v1/overview | jq .server_rev`) and the date at the top of the report. Re-measuring later on a new revision must say which findings are fixed.
2. **Walk and score every page** at 1440×900: each route in `web/src/pages.ts` plus one item page, one run transcript and one dialog per kind (open, then Cancel). Screenshot and score each with `impeccable/critique-rubric.md` (personas Alex and Sam).
3. **Measure uniformity and responsiveness** with `measure.js` (this folder). The Playwright MCP only reads files under its own output folder, so copy it there first:
   ```bash
   cp .claude/skills/ux-audit/measure.js "$(ls -d /var/folders/*/*/T/.playwright-mcp 2>/dev/null | head -1)/ux-measure.js"
   ```
   then `browser_run_code_unsafe { filename: "<that path>" }`. Edit `BASE`/`PAGES` at its top for another instance. It returns, per page: h1/h2 sizes, content width, button heights, small targets (<24 px), card radii, status pill styles, link colours, text sizes, raw IDs, `snake_case` terms, unlabeled and duplicate-named fields, console errors; and per page × size (1440, 1024, 768, 390) × theme (light, dark): sideways overflow, clipped controls, text under 11 px, sidebar width; plus the slowest API calls.
   Then look at the worst size per page with a screenshot (390×844 at least) and a short height (390×560: sticky parts covering content).
4. **Read the system, then compare to the code.** `design-system/{foundations,components,patterns,dx,writing}.md`, `web/src/index.css`, `web/src/tokens.css`. Count usage under `web/src/views` and `web/src/components`: `text-*` sizes, `rounded-*`, `max-w-*`, `StatusBadge` vs `Badge`, `Loading/EmptyState/ErrorNote`, `LINK_CLASS`. Name every place where a written rule is not followed (patterns.md "Decision rules" by number) and why the code lets it drift (what no test checks).
5. **Agents and keyboard.** `vercel/command.md`; then ours: `?`, `⌘K`, `j/k`; dialogs are `<dialog>` or `role=dialog`; every UI action has a CLI equivalent (`npm run -s factory -- --help`).
6. **Performance and states.** Slow APIs (> 1 s) from step 3; placeholders that never resolve; worst-case content from `emil-kowalski/break-ui/CATALOG.md`, entered on a sandbox only.
7. **Write the report** (structure below). Every claim is measured or seen; say what you did not check. Prefer tables of numbers over adjectives.
8. **File tasks (if asked).** Follow `scripts/idle-agents/feedback.md` (title ≤ 50 chars, AS-IS → TO-BE, Found by, Done when). Check open items first (`curl -s http://127.0.0.1:4310/api/v1/items`, `npm run -s factory -- task list`) and skip or reference duplicates. Group findings that share one fix. File with `npm run -s factory -- task create --title ... --body-file ...` from the software-factory checkout.

## Report structure (`FEEDBACK.md`)

1. Header: date, revision, URL, goals.
2. Summary: the one main problem, then the top 5 changes.
3. Method (what was walked and measured, what was not checked).
4. Uniformity audit: a page × property table (h1, h2, width, button heights, badges, raw IDs, `snake_case`), then one row per difference: what differs, where, impact, fix.
5. Responsive: per page × size × theme failures, with screenshots.
6. Why it drifts (code and tests), and a structure check to add to `npm run check:responsive`.
7. Design system: type, colour roles, status vocabulary, missing components.
8. Information architecture.
9. Long-running and at-scale UX.
10. Performance and loading.
11. Agents (data attributes, CLI parity, `⌘K` actions, shortcuts).
12. Smaller items.
13. Suggested order (step, change, size, which findings it fixes).

The report must stand alone: someone who never saw this session can act on it.
