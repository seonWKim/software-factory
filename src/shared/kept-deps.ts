// Dependencies a pooled run folder kept from its last lease (design 05-sandbox.md, Sandbox pool): the pool sandbox
// stamps a slot with the lock file hash of the node_modules it keeps, and hands it to the next run as
// `SandboxHandle.kept_deps` when the run's own lock file hashes the same. The warm step may then skip its restore.

import { sha256Hex } from "./hash.js";

/** The lock file whose hash names a node_modules install. */
export const LOCK_FILE = "package-lock.json";
/** The manifest that, with the lock file, decides what node_modules holds. */
export const MANIFEST_FILE = "package.json";
/** The folder the pool keeps between leases. */
export const DEPS_DIR = "node_modules";

/** The hash a node_modules install is stamped with: the first 16 hex characters of the lock file's sha256. */
export function lockHash(lockText: string): string {
  return sha256Hex(lockText, 16);
}

/**
 * The seam for the warm step (wired after wi_d279234b): true when the folder already holds the node_modules for
 * `lockText`, kept by the sandbox from an earlier lease, so neither a cache restore nor an install has to run.
 */
export function depsKept(handle: { readonly kept_deps?: string }, lockText: string): boolean {
  return handle.kept_deps !== undefined && handle.kept_deps === lockHash(lockText);
}
