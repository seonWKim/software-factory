import { join } from "node:path";
import type { PathCompanion } from "../../src/shared/config-types.js";
import type { Floor } from "../../src/shared/policy.js";
import { applyCompanions, companionNote } from "../../src/core/companions.js";
import { triageSpec } from "./fakes/config.js";

// Shared by the path-companions test files (design 04-triage.md): a triage answer, a schema entry and the repo root.

export const REPO_ROOT = join(import.meta.dirname, "..", "..");
export const SCHEMA: PathCompanion[] = [
  { when: "src/impl/store/sqlite/schema.ts", also: ["src/impl/store/sql/sql-factory-store.ts", "tests/store-contract.test.ts"] },
];

export const answer = (over: Record<string, unknown>) => ({ ...triageSpec, ...over });

/** The allowed paths and added paths after the built-in rules, for an answer naming `files` in both lists. */
export const allowedAfter = (files: string[], floors: Floor[] = []) => {
  const out = applyCompanions(answer({ allowed_paths: files, files_to_change: files }), [], floors);
  return { paths: (out.answer as { allowed_paths: string[] }).allowed_paths, added: out.added };
};

/** The applied-defaults lines that are the kind rule note for `reason` (wi_06303973). */
export const kindNote = (files: string[], reason: string) => {
  const out = applyCompanions(answer({ allowed_paths: files, files_to_change: files }), [], []);
  return ((out.answer as { applied_defaults?: string[] }).applied_defaults ?? []).filter((d) => d === companionNote(reason));
};
