# Foundations

The scales every dashboard component draws from. The source is `tokens.json`; `web/src/tokens.css` is generated from it (`npm run build:tokens`) and `web/src/index.css` maps the names to Tailwind classes. Components use these classes only: no hex colour and no Tailwind palette colour (`tests/design-system.test.ts` checks both).

## Colour

Each colour has a light and a dark value; `.dark` on `<html>` switches them, so a class such as `bg-surface` is right in both themes.

Named themes (Nord, Rosé Pine, Gruvbox, High contrast, Color-blind safe) are token overrides under `tokens.json` `themes`, written as `[data-theme="<slug>"]` blocks. Gongbang, the table's values, is the default and has no override. Components use the same classes; every theme passes the contrast checks in both modes.

| Token | Class | Light | Dark | Use |
|---|---|---|---|---|
| `bg` | `bg-bg` | #F7F9F7 | #151917 | page background |
| `surface` | `bg-surface` | #FFFFFF | #1E2321 | cards, controls, menus |
| `surface-2` | `bg-surface-2` | #EEF2EF | #29302D | hover, table heads, neutral badge |
| `selected` | `bg-selected` | #E6EDEB | #28322F | the selected row and a pressed Button: the accent mixed over `surface` (12%, less where text on it would fall under 4.5:1), with `text-accent` on it |
| `border` | `border-border` | #DDE3DF | #323A36 | dividers, table and card edges |
| `border-strong` | `border-border-strong` | #BAC3BE | #56605B | control edges, dashed empty boxes |
| `text` | `text-text-1` | #1A1F1D | #EFF3F1 | body text |
| `text-2` | `text-text-2` | #59625E | #9FA8A4 | secondary text, hints |
| `text-3` | `text-text-3` | #616A66 | #909A95 | placeholders, counts |
| `accent` | `text-accent` | #2C6A5C | #8CCDBB | the primary Button, the selected-tab underline, and text on the `selected` fill (the current row, a pressed Button); never other text |
| `ember` | `fill-ember` | #F2A55F | #F2A55F | the dot of the Gongbang mark |
| `running` | | #1D4ED8 | #60A5FA | a running task |
| `done` | | #15803D | #4ADE80 | a finished task |
| `failed` | | #B91C1C | #F87171 | a failed task |
| `focus` | `outline-focus` | #1D4ED8 | #60A5FA | the focus ring |

`running`, `done` and `failed` have no Tailwind class yet; use the pills below.

### Pills (status colours)

Four tones, each with `bg`, `fg` and `border`. Classes: `bg-pill-<tone>-bg text-pill-<tone>-fg` (borders have no class yet).

| Tone | bg light / dark | fg light / dark | Meaning |
|---|---|---|---|
| `ok` | #E8F2EC / #284335 | #0E5328 / #4ADE80 | ready, done |
| `warn` | #F8EEE6 / #483D25 | #753606 / #FBBF24 | waits for you or triage |
| `bad` | #F8E8E8 / #482F33 | #B91C1C / #FBAAAA | stuck, failed, destructive |
| `info` | #E8EDFB / #2C394B | #1D4ED8 / #60A5FA | running, a note |

An item's, a run's or a worker's state maps to its label and tone in one place, the state table in `src/shared/states.ts`; `StatusBadge` and `Badge` in `web/src/components/ui/badge.tsx` read it, and `TONE_CLASS` there maps a tone to its tokens. Never write a second map.

## Type

| Step | Size | Line height | Class | Use |
|---|---|---|---|---|
| `xs` | 0.6875rem (11 px) | 0.875rem (14 px) | `text-xs` | badges, hints, small controls |
| `sm` | 0.8125rem (13 px) | 1.125rem (18 px) | `text-sm` | body, tables, controls |
| `base` | 0.9375rem (15 px) | 1.375rem (22 px) | `text-base` | reading text |
| `lg` | 1.25rem (20 px) | 1.625rem (26 px) | `text-lg` | large figures |
| `xl` | 1.75rem (28 px) | 2.125rem (34 px) | `text-xl` | page title |

`index.css` maps each step to its Tailwind class with its line height, so `text-xl` is the `xl` step, not Tailwind's default.

The roles (`type-roles` in `tokens.json`):

| Role | Step and weight | Where |
|---|---|---|
| page title | `text-xl font-semibold` | `PageHeader`'s h1 |
| section title | `text-base font-semibold` | `Card`'s h2, `CardSection`'s h3 |
| body | `text-sm` | text, tables, controls |
| meta | `text-xs` | badges, hints, times, counts under a value |

Numbers that line up in a column use `tabular-nums`.

## Spacing

Steps (Tailwind's unit is 0.25rem): `1` 0.25rem, `2` 0.5rem, `3` 0.75rem, `4` 1rem, `6` 1.5rem, `8` 2rem, `12` 3rem. Use these for gaps and padding; half steps (`py-1.5`, `px-1.5`) are for dense controls and badges.

## Radius

| Step | Value | Class | Use |
|---|---|---|---|
| `control` | 0.5rem | `rounded-control` | buttons, inputs, tables, notices |
| `row` | 0.625rem | `rounded-row` | list rows (`ROW_HOVER`), a list box inside a Card, menu items |
| `box` | 0.625rem | `rounded-box` | grouped boxes, empty states |
| `card` | 1rem | `rounded-card` | cards, dialogs |
| `pill` | 9999px | `rounded-pill` | badges, switches |

## Shadow

| Step | Light | Dark | Class | Use |
|---|---|---|---|---|
| `sm` | `0 1px 2px 0 rgb(0 0 0 / 0.05)` | `0 1px 2px 0 rgb(0 0 0 / 0.4)` | `shadow-sm` | a raised thumb or a small button over an image; never a card |
| `lg` | a 12 px soft drop at 16 % black, with a 4 px one at 8 % | the same at 60 % and 40 % | `shadow-lg` | what floats over a live page: menu, popover, toast; never a modal, whose backdrop already sets it apart |

Both live in `tokens.json` (`shadows`, per theme) and reach `tokens.css` as `--sh-sm` and `--sh-lg`.

## Motion

| Token | Value | Class | Use |
|---|---|---|---|
| `motion.press` | 120 ms | `duration-press` | a pressed button |
| `motion.small` | 150 ms | `duration-small` | tooltip, segment and switch thumb, chevron |
| `motion.menu` | 180 ms | `duration-menu` | menu, popover, toast |
| `motion.panel` | 240 ms | `duration-panel` | dialog |
| `ease.out` | `cubic-bezier(0.23, 1, 0.32, 1)` | `ease-out` | what enters, leaves or answers a press |
| `ease.move` | `cubic-bezier(0.77, 0, 0.175, 1)` | `ease-move` | what moves from one place to another on screen |

`tokens.css` declares them as `--mo-*` and `--ez-*`. `ease-out` is our curve, not Tailwind's. When to move at all: `patterns.md`, Motion.

## Breakpoint

`SM_PX` (640, Tailwind's `sm`) in `parts.tsx`: below it every table is a list of cards and the sidebar is narrow.
