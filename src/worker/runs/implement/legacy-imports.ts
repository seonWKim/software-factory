// The implement run's one seam to the legacy core/ and interfaces/ modules: implement.run.ts and the files split
// out of it (implement-sync.ts, implement-checks.ts, implement-wip.ts) import them only through here, so the split
// adds no legacy import edge (dependency-direction and kinds ratchets). When a module moves, only this file changes.
export { AGENT_STOP_CHECKS_DEFAULT, withoutUiCheck } from "../../../shared/ui-check.js";
export { settingValues } from "../../../shared/settings-values.js";
export type { ModelClass } from "../../../shared/model-choice.js";
export { type DiffStat, type FloorHit, diffStat, overSizeLimit, requiredTier, sizeDetail } from "../../../shared/diff-gate.js";
export { NumstatError, diffGates, scopeGate } from "../../../shared/pre-push.js";
export { PrePushSelection } from "../../../core/checks.js"; export { BASE_CHECKOUT_DIR, CHECKS_FAILED_RUN, type DoneCheckResult, TOOLCHAIN_MISSING, checkCommands, checkedLinesText, doneCheckRound, failingTestFiles, manualLines, toolchainMissing, withTestFiles } from "../../../shared/checks.js"; export { checkedLines, commandText } from "../../../shared/checks.js";
export { type CheckResult } from "../../../shared/checks.js";
export { IMPLEMENT_SCHEMA, NEEDS_HUMAN_MAX_CHARS, NEEDS_HUMAN_MAX_PATHS, type NeedsHuman, SPEC_CONFLICT, findingLine, parseImplement, parseReview } from "../../../shared/outputs.js"; export { removedPins } from "../../triage-pins.js"; export { sizeCaps } from "../../../shared/size-caps.js";
export { CHECKS_ENV, CHECKS_ENV_LIMIT, PREFLIGHT_FAILED, branchFor, isCovered, wipBranchFor } from "../../../shared/policy.js";
export { mergeAppendedConflicts } from "../../mechanical.js";
export { type ConflictFile, renderResolvePrompt } from "../../../shared/resolve.js";
export { errorText } from "../../../core/log.js";
export type { Run, RunResume, WipRef, WorkItem } from "../../../shared/types.js";
export type { AgentRunSpec, GateHooks, PackRefusal, StopSelection } from "../../../shared/agent-runner.js";
export type { SandboxHandle } from "../../../shared/sandbox.js";
export { PREFLIGHT, type ToolCallContext } from "../../../shared/tool-broker.js";
