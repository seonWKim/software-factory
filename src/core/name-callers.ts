// Callers of a changed name (design 04-triage.md, 2026-12-10): a spec that changes an exported name's signature or
// type also needs the src/ files that import that name. Triage names the changed exports (`changed_names`); the
// controller looks up their importers on the base branch and adds each file to `allowed_paths`, up to a cap. Over
// the cap no importer path is added: the spec goes back to triage once, asking for phases.

import { isCovered } from "../shared/policy.js";
import { isRecord } from "../shared/is-record.js";
import type { AddedPath } from "../shared/spec-comment.js";

/** The most importer files of one changed name that are added to `allowed_paths`. */
export const MAX_NAME_CALLERS = 10;

/** One changed name with more importers than the cap. */
export interface OverCapName { name: string; count: number }

/** The importer files to add, or the names over the cap with their counts. */
export interface NameCallers { paths: string[]; over: OverCapName[] }

/**
 * `importers` maps a changed name to the files that import it (the defining file excluded here, in case the lookup
 * returned it). A name over the cap adds none of its files. A file shared by several names counts once per name.
 */
export function nameCallers(
  names: readonly string[],
  importers: ReadonlyMap<string, readonly string[]>,
  defining: readonly string[] = [],
  cap: number = MAX_NAME_CALLERS,
): NameCallers {
  const paths = new Set<string>();
  const over: OverCapName[] = [];
  for (const name of new Set(names)) {
    const files = [...new Set(importers.get(name) ?? [])].filter((f) => f.startsWith("src/") && !defining.includes(f));
    if (files.length > cap) over.push({ name, count: files.length });
    else for (const f of files) paths.add(f);
  }
  return { paths: [...paths].sort(), over };
}

const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** The changed names of a triage answer (none when it names none or the field is not a string list). */
export const changedNamesOf = (answer: unknown): string[] => (isRecord(answer) && isStrs(answer.changed_names) ? answer.changed_names : []);

/**
 * The answer with each importer file added to `allowed_paths` (one already covered is skipped), the `added` paths with
 * the name that caused them, and the names over the cap. Never mutates `answer`.
 */
export function applyNameCallers(answer: unknown, importers: ReadonlyMap<string, readonly string[]>): { answer: unknown; added: AddedPath[]; over: OverCapName[] } {
  const names = changedNamesOf(answer);
  if (!isRecord(answer) || !isStrs(answer.allowed_paths) || names.length === 0) return { answer, added: [], over: [] };
  const { paths, over } = nameCallers(names, importers);
  const allowed = [...answer.allowed_paths], added: AddedPath[] = [];
  for (const path of paths) {
    if (isCovered(path, allowed)) continue;
    allowed.push(path);
    added.push({ path, because: `imports ${names.find((n) => importers.get(n)?.includes(path)) ?? "a changed name"}` });
  }
  return { answer: added.length > 0 ? { ...answer, allowed_paths: allowed } : answer, added, over };
}

/** The feedback that sends a spec back to triage once, asking for phases; it starts with `PHASES_FEEDBACK_MARK`. */
export const PHASES_FEEDBACK_MARK = "The spec changes a name with more importers than the cap";

export function phasesFeedback(over: readonly OverCapName[], cap: number = MAX_NAME_CALLERS): string {
  return [
    `${PHASES_FEEDBACK_MARK} (${cap} files). The factory added none of their paths to allowed_paths.`,
    "",
    ...over.map((o) => `- \`${o.name}\`: ${o.count} importer files, the cap is ${cap}`),
    "",
    "Split the change into phases: add the new form, move the callers in a later phase, then remove the old one.",
  ].join("\n");
}

/** Whether `text` has an `import { … name … }` or `import type { … }` statement naming `name` (`a as b` names `a`); not `import * as` or a re-export. */
export function importsName(text: string, name: string): boolean {
  for (const m of text.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["'][^"']+["']/g)) {
    for (const part of m[1]!.split(",")) if (part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim() === name) return true;
  }
  return false;
}
