# 2026-12-06: prune tests that give no value

**Result:** 144 fewer tests (10,859 to 10,715) and 6 fewer test files (882 to 876), with no failures, in four commits, one per class. The gain is maintenance, not speed: the removed tests took about 25 s of test time in an 18-minute run. The wall time fell from 1,098 s to 836 s, but the host load differed between the two runs, so that drop is not caused by this change. Coverage of the review was partial (see Measure).

## Idea

**Symptom:** the owner asked to cut tests that are out of date, stale, duplicate, or that only test a library, the language or a constant against its own literal. The repo rule is that every test must fail for a bug you can name.

**Classes, before measuring:**
1. out of date: tests of removed code, flags or one-off edits;
2. stale: tests whose setup no longer reaches what they claim to test;
3. duplicate: the same behaviour through the same path as another test;
4. no value: a constant, default, descriptor or checked-in config value compared with its own literal; a type or prototype the compiler already enforces; a source-text grep for a rule an architecture test already enforces; design-doc wording.

## Measure

| What | Command | Before | After |
|---|---|---|---|
| Full suite | `/usr/bin/time -p npm test -- --reporter=json --outputFile=<file>` | 882 files, 10,859 tests (40 skipped), 1,098 s wall, 2,094 s user CPU | 876 files, 10,715 tests (40 skipped), 836 s wall, 2,083 s user CPU |
| Load average (1 min) while it ran | `uptime` every 15 s | median 51.8, max 72.5 | median 55.6, max 85.0 |
| Candidate test time | per-test `duration` in the JSON report | about 25 s for 170 candidates | |

- Review method: every test file was screened by test name, and a scan flagged constant-equals-literal, typeof-only, defined-only and expect-less tests. About a third of the files were read in full; the large behaviour files (slack-source, ui-commands, ui-api, flow, supervisor) were only screened by name. More candidates are likely there.
- All 40 skipped tests depend on the host (sockets, the macOS sandbox, `sqlite3` on the path, running as root), so none of them is stale.
- Left out on purpose: the guard tests, `tests/architecture/`, `tests/boundaries.test.ts`, store and interface contracts, plugin-registry tests (7 candidates), and the 74 files the runs-on-bus migration changes (9 candidates, to review after the migration).

## Improve

| Commit | Class | Tests removed |
|---|---|---|
| `5b282c0ee` | out of date | 4 test blocks |
| `3904bb9b6` | stale | 2 test blocks |
| `0fc8f0529` | duplicate | 52 test blocks, 5 of the files whole |
| `913db2fc3` | no value | 57 test blocks, 1 file whole |

The 115 test blocks count 144 tests, since `it.each` blocks run once per row.

Kept on review, although a reviewer listed them:
- per-route and per-command permission checks (no generic test checks read on GET and owner on POST);
- the prompt and `AGENTS.md` wording tests (the owner's decision);
- colour scans that also refuse rgb, hsl and oklch;
- a secret-leak test, and two purity guards;
- the golden prompt hashes;
- checked-in config tests that other tests or docs depend on: `settings.test.ts`, `update-branch` `test_command`, the `setup-guided` fixture, and the `build:desktop:macos` script name.

## Verify

- Each commit: its touched files pass (`npm test -- <files>`), and so do the always-run set (`tests/architecture/`, `tests/boundaries.test.ts`, store and interface contracts, `tests/docs-size.test.ts`, `tests/change-ref-forms.test.ts`, `tests/web-i18n-text.test.ts`) and `npm run typecheck`.
- Full suite after: 0 failed.
- Quality signal to watch for 7 days (to 2026-12-13): no bug reaches main that a removed test named.

## Rules learned

- **Twin tests are not duplicates when their subjects differ.** Two tests with the same assertion over different route lists each guard their own routes.
- **A literal comparison can still guard a rule.** A test that compares a declaration with its literals is worth keeping when the literal is a permission.
