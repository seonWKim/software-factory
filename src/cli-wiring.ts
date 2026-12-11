// The root functions the CLI commands use, gathered once for main.ts to pass to every command call (ctx.wiring).
// The fields are typed by CliWiring (src/cli/command.ts), so the compiler checks they agree with src/compose.ts.

import { Plugins, addSchedule, build, buildUiParts, dailyTriggerOn, buildStatsStore, localAuth, ownerRefusal, resolveProject, writeRoutine } from "./compose.js";
import { settingsBase } from "./core/settings-base.js";
import * as golden from "./golden.js";
import { createPlugin } from "./plugins.js";
import { RESUME_USAGE, parseResumeArgs, runResume, runStop } from "./resume-cmd.js";
import { loadConfig, localProject, sandboxEnforcement } from "./load-config.js";
import { doctor } from "./setup.js";
import type { CliWiring } from "./cli/command.js";

export function buildCliWiring(): CliWiring {
  const { addCase, buildGoldenRunDeps, compareCases, formatCompare, formatReport, genTriageDrafts, parseAddArgs, parseCompareArgs, parseGenArgs, parseRunArgs, renderSpec, runCases } = golden;
  return {
    Plugins, localAuth, ownerRefusal, writeRoutine, buildStatsStore, build, settingsBase, resolveProject, doctor, createPlugin,
    loadConfig, localProject, sandboxEnforcement, addSchedule, dailyTriggerOn, buildUiParts,
    resume: { RESUME_USAGE, parseResumeArgs, runResume, runStop },
    golden: { addCase, buildGoldenRunDeps, compareCases, formatCompare, formatReport, genTriageDrafts, parseAddArgs, parseCompareArgs, parseGenArgs, parseRunArgs, renderSpec, runCases },
  };
}
