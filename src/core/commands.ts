// The gate commands' re-export hub (design 04-gate-commands): the controller units import the command helpers, the
// command table and the core helpers they need from here. The commands' own code is in src/shared/commands.ts.

export * from "../shared/commands.js";
export * from "./commands-reexports.js"; // the re-export hub for the controller units
export { COMMANDS, COMMAND_PHASES, type CommandPhase, type CommandState, commandSpec } from "../shared/command-specs.js";
// the command table
import type { Run } from "../shared/types.js";

/**
 * What a note stored now reaches (`task note` and a source comment's `/note`): a running implement or review run read
 * its "Notes from the approver" when it started, so the sentence names it and says the note reaches the next run;
 * null when no such run is running.
 */
export function noteNextRunLine(runs: readonly Pick<Run, "id" | "kind" | "status">[]): string | null {
  const run = runs.find((r) => r.status === "running" && (r.kind === "implement" || r.kind === "review"));
  return run ? `noted; the running ${run.kind} run (${run.id}) will not see it, it reaches the next run. To act on it now, use \`/revise <feedback>\`.` : null;
}
