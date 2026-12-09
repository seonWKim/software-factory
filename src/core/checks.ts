// The pre-push checks (design §4, decided 2026-11-03): `repo.check_commands`, run in order before every push,
// stopping at the first failure. One list everywhere: the implement run before push and in its merge-conflict
// step, the update run on the merged branch, the resolve run after install.

import type { FactoryConfig } from "../shared/config-types.js";

import { type SelectionRecord, type TestSelection, recordOf, selectTests } from "./test-selection.js";
import type { TrustedGit } from "../shared/pre-push.js";

import type { GateEntry } from "../shared/checks.js"; import { gateArgv, gateDir } from "../shared/checks.js"; import { copyEntry, withTestFiles } from "../shared/checks.js";

/**
 * `commands` with the one whose argv equals `repo.test_command` run on the selected files only (appended as the base
 * rerun appends them, withTestFiles); every other command, typecheck included, runs whole. No `repo.test_selection`:
 * `commands` as they are, no selection. The selection and its reason go to `log` before any command runs, then one
 * line per test picked by a read; a selection that cannot be made (git failed) is full. `baseSha`: the diff is
 * `baseSha...HEAD` (a build: the branch; the merge check: the merged result). `stop` (the Stop check only, decided
 * 2026-12-07): never full; a hub or full-list change is walked like any other, and a failed selection runs the
 * always-run list only.
 */
export async function selectedChecks(
  repo: Pick<FactoryConfig["repo"], "test_command" | "test_selection">, commands: readonly GateEntry[], git: TrustedGit, baseSha: string, log: (line: string) => void,
  opts: { stop?: boolean } = {},
): Promise<{ commands: GateEntry[]; selection: TestSelection | null }> {
  const same = (c: GateEntry) => isTestCommand(repo.test_command, c);
  if (!repo.test_selection || !commands.some(same)) return { commands: commands.map(copyEntry), selection: null };
  let s: TestSelection;
  try {
    s = await selectTests(git, baseSha, repo.test_selection, { goWhole: !opts.stop });
  } catch (err) {
    const why = (err instanceof Error ? err.message : "unknown").slice(0, 250);
    const always = repo.test_selection.always;
    s = opts.stop
      ? { full: false, files: [...always], reason: `${always.length} files, the selection failed (${why}): the always-run list only`, changed: [] }
      : { full: true, reason: `full: the selection failed: ${why}` };
  }
  log(`test selection: ${s.reason}${s.full ? "" : `: ${s.files.join(" ")}`}`);
  for (const r of s.full ? [] : (s.reads ?? [])) log(`test selection: ${r.test} reads ${r.path}`);
  return { commands: commands.map((c) => (same(c) && !s.full ? withTestFiles(c, s.files) : copyEntry(c))), selection: s };
}

/** Whether `c` is `repo.test_command` itself: a plain argv only (a folder entry is another command). */
function isTestCommand(test: readonly string[], c: GateEntry): boolean {
  return gateDir(c) === undefined && gateArgv(c).length === test.length && test.every((a, i) => gateArgv(c)[i] === a);
}

/**
 * One build's test selection (design §4), for the implement run's rounds and the interactive finish: each round's
 * commands (selectedChecks), and the last selection made, for the run's outcome.
 */
export class PrePushSelection {
  private last: TestSelection | null = null;

  constructor(private readonly repo: Pick<FactoryConfig["repo"], "test_command" | "test_selection">, private readonly log: (line: string) => void) {}

  async commands(commands: readonly GateEntry[], git: TrustedGit, baseSha: string): Promise<GateEntry[]> {
    const s = await selectedChecks(this.repo, commands, git, baseSha, this.log);
    this.last = s.selection ?? this.last;
    return s.commands;
  }

  /** What the run records: the last selection. Null: none made. */
  record(): SelectionRecord | null {
    return this.last && recordOf(this.last);
  }
}

