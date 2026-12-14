// The merge queue's warm folder (design 05-sandbox-pool.md, Lanes): a merge check skips its install step when the
// sandbox kept the node_modules of an earlier check in the folder (`SandboxHandle.kept_deps`) for the lock file the
// merged result has, and the merge changed neither package.json nor package-lock.json. Any change to either installs.

import { LOCK_FILE, MANIFEST_FILE, depsKept } from "../../../shared/kept-deps.js";
import type { SandboxHandle } from "../../../shared/sandbox.js";
import type { Worker } from "../../runner.js";

/** Whether the folder's kept node_modules already match `merged_sha`'s manifests, merged on `base_sha`: then no install runs. */
export async function installKept(w: Pick<Worker, "git" | "gitRaw">, handle: SandboxHandle, base_sha: string, merged_sha: string): Promise<boolean> {
  if (handle.kept_deps === undefined) return false;
  const changed = await w.git(handle, ["diff", "--name-only", "-z", "--no-renames", base_sha, merged_sha, "--", MANIFEST_FILE, LOCK_FILE]);
  if (changed.split("\0").some(Boolean)) return false;
  const lock = await w.gitRaw(handle, ["cat-file", "blob", `${merged_sha}:${LOCK_FILE}`]);
  return lock.exit_code === 0 && depsKept(handle, lock.stdout);
}
