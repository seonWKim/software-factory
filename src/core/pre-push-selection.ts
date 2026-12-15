// One build's test selection state (design §4): the last selection made across the run's rounds.

import type { FactoryConfig } from "../shared/config-types.js";
import type { GateEntry } from "../shared/checks.js";
import type { TrustedGit } from "../shared/pre-push.js";
import { selectedChecks } from "./checks.js";
import { type SelectionRecord, type TestSelection, recordOf } from "./test-selection.js";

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
