// The gate-list hold of auto mode's merge (design 03-risk): which gated files a reviewed change touched. Its own
// module: core/local-merge.ts cannot import the gate list (improver.ts) without an import cycle through standing.ts.

import { gatePathTouched, isGatePath } from "./improver.js";
import type { WorkItem } from "../shared/types.js";

/** The most changed files an implement run stores as `pr_files` (the worker's MAX_PR_FILES): a list this long may be cut. */
const PR_FILES_CAP = 500;

/**
 * The gate-list paths that hold `item`'s change for the owner's merge in auto mode (design 03-risk; owner decision
 * 2026-12-05: the files the change touched, not the spec's allowed paths). Every changed file (`pr_files`, the
 * worker's diff from the base) on the gate list. When the changed files are unknown or may be cut at the cap, the
 * allowed paths and files as before: the first that touches the gate list. Empty: none.
 */
export function mergeGatePaths(item: Pick<WorkItem, "allowed_paths" | "pr_files">): string[] {
  const files = item.pr_files;
  if (files !== null && files.length > 0 && files.length < PR_FILES_CAP) return files.filter(isGatePath);
  const first = gatePathTouched([...item.allowed_paths, ...(files ?? [])]);
  return first === null ? [] : [first];
}
