// The root functions the CLI commands use, gathered once for main.ts to pass to every command call (ctx.wiring).
// The fields are typed by CliWiring (src/cli/command.ts), so the compiler checks they agree with src/compose.ts.

import { Plugins, buildStatsStore, localAuth, ownerRefusal, writeRoutine } from "./compose.js";
import type { CliWiring } from "./cli/command.js";

export function buildCliWiring(): CliWiring {
  return { Plugins, localAuth, ownerRefusal, writeRoutine, buildStatsStore };
}
