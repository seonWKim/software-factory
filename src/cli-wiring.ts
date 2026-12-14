// The root functions the CLI commands use, gathered once for main.ts to pass to every command call (ctx.wiring).
// The fields are typed by CliWiring (src/cli/command.ts), so the compiler checks they agree with src/compose.ts.

import { Plugins, addSchedule, build, buildSessionParts, buildStatsStore, buildUiParts, cleanupReport, dailyTriggerOn, hostCleaner, localAuth, ownerRefusal, resolveProject, uiPort, writeRoutine, writeSkillVerdict } from "./compose.js";
import { settingsBase } from "./core/settings-base.js";
import * as golden from "./golden.js";
import { createPlugin, selectedSources } from "./plugins.js";
import { RESUME_USAGE, parseResumeArgs, runResume, runStop } from "./resume-cmd.js";
import { loadConfig, localProject, sandboxEnforcement } from "./load-config.js";
import { SESSION_USAGE, parseSessionArgs, runSession, sessionAwake, sessionDeps, sessionWho } from "./session-cmd.js";
import { doctor, doctorChecks, setSecret } from "./setup.js";
import { PASSPORT_KEY } from "./identity/index.js";
import { statePassportKeyStep } from "./identity/plugins/local/local-key.js";
import { secretName } from "./shared/secret-store.js";
import { parseEnvFile } from "./impl/secrets/env-file-secret-store.js";
import { processChannel, runDev, runDevChild, runRoles } from "./supervisor.js";
import { startUi } from "./ui/server.js";
import type { CliWiring } from "./cli/command.js";

export function buildCliWiring(): CliWiring {
  const { addCase, buildGoldenRunDeps, compareCases, formatCompare, formatReport, genTriageDrafts, parseAddArgs, parseCompareArgs, parseGenArgs, parseRunArgs, renderSpec, runCases } = golden;
  return {
    Plugins, localAuth, ownerRefusal, writeRoutine, buildStatsStore, build, settingsBase, resolveProject, doctor, createPlugin,
    loadConfig, localProject, sandboxEnforcement, addSchedule, dailyTriggerOn, buildUiParts,
    writeSkillVerdict, buildSessionParts, uiPort, selectedSources, doctorChecks, startUi, hostCleaner, cleanupReport,
    // The migrate passport key step writes SF_PASSPORT_KEY through setup's setSecret and reads it with the store's parser (design 08-permissions).
    passportKeyStep: (loaded) => statePassportKeyStep(loaded, PASSPORT_KEY, (v) => setSecret(loaded.secretsFile, secretName(PASSPORT_KEY), v), parseEnvFile),
    session: { SESSION_USAGE, parseSessionArgs, runSession, sessionAwake, sessionDeps, sessionWho },
    dev: { processChannel, runDev, runDevChild, runRoles },
    resume: { RESUME_USAGE, parseResumeArgs, runResume, runStop },
    golden: { addCase, buildGoldenRunDeps, compareCases, formatCompare, formatReport, genTriageDrafts, parseAddArgs, parseCompareArgs, parseGenArgs, parseRunArgs, renderSpec, runCases },
  };
}
