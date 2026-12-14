// Which paths an implement run's needs-human ask may be granted without the owner (design 05-restarts, 2026-11-15;
// a few ordinary files too since 2026-11-19; annotated gate files on tier 3 and above since 2026-12-05, design 03-risk).

import { isGatePath } from "./improver.js";
import { PROTECTED_PATHS } from "./standing.js";
import { globToRegExp } from "../shared/tools/glob.js";

/** Refused by the automatic grant only, at any folder depth; they are not on the shared gate list (GATE_PATHS). */
const AGENT_INSTRUCTIONS = ["CLAUDE.md", "AGENTS.md"];

/** Whether `path` is an agent instructions file or on the gate list: never granted automatically. */
function refused(path: string): boolean {
  return isGatePath(path) || AGENT_INSTRUCTIONS.includes(path.split("/").at(-1)!);
}

/**
 * Whether every asked path is a test file (matched by one of `globs`) and none is on the gate list, CLAUDE.md or
 * AGENTS.md. No paths: false, there is nothing to grant.
 */
export function testPathsOnly(paths: readonly string[], globs: readonly string[]): boolean {
  const res = globs.map(globToRegExp);
  return paths.length > 0 && paths.every((p) => !refused(p) && res.some((re) => re.test(p)));
}

/**
 * At most this many ordinary (non-test) files are granted without the owner (decided 2026-11-19): enough for the
 * usual miss (a text area file, a moved component, a generated doc), small enough that a wrong plan still reaches the
 * owner.
 */
export const MAX_ORDINARY_GRANT = 3;

/**
 * Whether `paths` are a few ordinary files: 1 to MAX_ORDINARY_GRANT files (no folders, no globs), none on the gate
 * list, CLAUDE.md or AGENTS.md. Test paths are judged by `testPathsOnly`, with no count limit.
 */
export function fewOrdinaryPaths(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.length <= MAX_ORDINARY_GRANT && paths.every((p) => !refused(p) && isFile(p));
}

/** A single file: no folder, no glob. */
const isFile = (p: string): boolean => !p.endsWith("/") && !p.includes("*");

/**
 * Never granted by the gate grant, annotated or not (design 03-risk, owner decision 2026-12-05): guard code (the
 * secret store, the egress scanner, the tool broker, the sandbox), permission and tool definitions, prompts and the
 * architecture ratchets.
 */
const GATE_NEVER: readonly string[] = [
  "src/impl/secrets/", "src/impl/egress/", "src/impl/broker/", "src/impl/sandbox/", "src/impl/grant/", "tests/architecture/",
  ...PROTECTED_PATHS.prompts!, ...PROTECTED_PATHS.permissions!, ...PROTECTED_PATHS.tools!,
];

/** Whether `path` is one of GATE_NEVER's files or under one of its folders. */
const neverGate = (path: string): boolean => GATE_NEVER.some((g) => (g.endsWith("/") ? path.startsWith(g) : path === g));

/**
 * Whether every asked path is a gate file the gate grant may take (design 03-risk, 2026-12-05): a single file on the
 * gate list, not guard code, a permission or tool definition, a prompt, an architecture ratchet, CLAUDE.md or
 * AGENTS.md. The tier, the annotation and the per-item count are the caller's. No paths: false.
 */
export function gatePathsOnly(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((p) => isGatePath(p) && !neverGate(p) && !AGENT_INSTRUCTIONS.includes(p.split("/").at(-1)!) && isFile(p));
}
