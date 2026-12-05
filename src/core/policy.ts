// shim: remove after in-flight branches merge (RFC 0015 M11)
export * from "../shared/policy.js";
export { githubRateLimitMessage, githubRateLimitReset } from "./forge-rate-limit.js";
/** A run another code_version journaled: the factory's own stop on a version switch, retried from scratch (#718, design 05-alarms). */
export const CODE_VERSION_RESTART = "code_version_restart";
