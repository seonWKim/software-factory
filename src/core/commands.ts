// The gate commands' re-export hub (design 04-gate-commands): the controller units import the command helpers, the
// command table and the core helpers they need from here. The commands' own code is in src/shared/commands.ts.

export * from "../shared/commands.js";
export * from "./commands-reexports.js"; // the re-export hub for the controller units
export { COMMANDS, COMMAND_PHASES, type CommandPhase, type CommandSpec, type CommandState, commandSpec } from "../shared/command-specs.js";
export { type CommandName } from "../shared/stores/command-specs.js"; // the command table
