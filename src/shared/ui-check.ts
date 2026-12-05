// The merge queue's UI check config (`repo.ui_check`) and the agent's default Stop checks.

import { gateArgv, type GateEntry } from "./checks.js";

/** `repo.ui_check`: a gate entry and the path prefixes whose change makes the merge check run it. */
export interface UiCheck {
  command: GateEntry;
  paths: string[];
}

/**
 * The implementer's `missing` list without the entries that name the UI check (design §4): it runs at merge on the
 * merged commit, where Chrome can start, so not running it in the sandbox is no missing work. An entry names the check
 * when it holds the command's last argument (e.g. `check:responsive`), in any case. No `repo.ui_check`: all kept.
 */
export function withoutUiCheck(missing: readonly string[], ui: UiCheck | undefined): string[] {
  const name = ui ? gateArgv(ui.command).at(-1)?.toLowerCase() : undefined;
  return name ? missing.filter((m) => !m.toLowerCase().includes(name)) : [...missing];
}

/** `agent_stop_checks` when factory.config.json gives none (design §4 Pre-push gates). */
export const AGENT_STOP_CHECKS_DEFAULT = 3;
