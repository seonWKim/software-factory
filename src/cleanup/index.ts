// The cleanup of closed items' leftovers on this host (design 08-cleanup): the pass, its handlers' contract and
// discovery, the shared removal-safety helper (teardown uses it too), the agent runtime's temp roots, the config block and the CLI's report.

export { agentTempRoots } from "./agent-temp-roots.js";
export { cleanupConfig } from "./config.js";
export { discoverHandlers } from "./discover.js";
export { type CleanupEnv, type HostProcess, type Resource } from "./handler.js";
export { hostProcesses, parseLsofCwd } from "./host-processes.js";
export { folderUnsafe, mergedRule } from "./removal-safety.js";
export { CLEANUP_REASON, Cleaner, type CleanupStore, type PassResult } from "./sweep.js";
export { reportLines } from "./report.js";
