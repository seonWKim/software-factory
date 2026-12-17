import type { ContextEntry } from "./config-types.js";

/** The first folder of a repo-relative path (a leading `./` or `/` dropped). */
const firstFolder = (path: string): string => path.replace(/^(\.\/|\/)+/, "").split("/")[0] ?? "";

/**
 * True when every path's first folder is a configured context's name: the spec's work sits in read-only context
 * folders the factory cannot write (design 04-triage). False for no paths and for no contexts.
 */
export function brainFolderOnly(paths: readonly string[], contexts: readonly Pick<ContextEntry, "name">[] | undefined): boolean {
  if (!contexts?.length || paths.length === 0) return false;
  const names = new Set(contexts.map((c) => c.name));
  return paths.every((p) => names.has(firstFolder(p)));
}

/** The name of the context folder the paths start in (the first one's), or null. */
export const contextFolderOf = (paths: readonly string[]): string => firstFolder(paths[0] ?? "");
