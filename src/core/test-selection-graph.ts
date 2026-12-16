// The import graph of test selection: which tracked file imports which, from `git grep` output, and the path helpers it uses.

/** A vitest test file, as vitest.config.ts includes them. */
export const isTest = (p: string) => p.startsWith("tests/") && /\.test\.tsx?$/.test(p);


/**
 * The relative import specifiers git grep matches: `from "./x"`, `import "./x"`, `import("./x")`, `require("./x")`,
 * `vi.mock("./x")` and `vi.importActual<...>("./x")`; also `const X = "./x"`, the path of an `import(X)` (decided
 * 2026-12-14: wider, never narrower). POSIX ERE, so no `\s`; SPECIFIERS is the same in JS.
 */
export const GREP_PATTERN = `(from|import|require|vi\\.mock|vi\\.importActual|const[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]*[[:space:]]*=)(<[^>]*>)?[[:space:]]*\\(?[[:space:]]*["']\\.\\.?/[^"']*["']`;
const SPECIFIERS = /(?:from|import|require|vi\.mock|vi\.importActual|const\s+[A-Za-z_$][\w$]*\s*=)(?:<[^>]*>)?\s*\(?\s*["'](\.\.?\/[^"']*)["']/g;
/** A type-only statement (`import type`, `export type`): no runtime edge. The full typecheck covers it (RFC 0023 §3). */
const TYPE_ONLY = /^\s*(?:import|export)\s+type\b/;


export const folderOf = (file: string) => file.split("/").slice(0, -1).join("/");

/** Repo-relative paths joined, `.` and `..` segments folded (core/ imports no node: module); null when it leaves the repository. */
export function fold(paths: readonly string[]): string | null {
  const parts: string[] = [];
  for (const seg of paths.join("/").split("/")) {
    if (seg === "..") {
      if (parts.pop() === undefined) return null;
    } else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

/** The tracked file `spec` names from `from`, trying the TypeScript sources a `.js` specifier stands for; null when none. */
function resolveSpecifier(from: string, spec: string, known: ReadonlySet<string>): string | null {
  const target = fold([folderOf(from), spec]);
  if (target === null) return null;
  const stem = target.replace(/\.(m|c)?jsx?$/, "");
  const tries = [target, `${stem}.ts`, `${stem}.tsx`, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}/index.ts`, `${target}/index.tsx`];
  return tries.find((t) => known.has(t)) ?? null;
}

/**
 * Importer lists by imported file, from `git grep -z` output (`path\0line` per line): runtime imports only, so a
 * type-only line adds no edge (the closing line of a multi-line `import type` still does: wider, never narrower).
 * Unresolved specifiers are dropped.
 */
export function importersOf(grep: string, known: ReadonlySet<string>): Map<string, Set<string>> {
  const by = new Map<string, Set<string>>();
  for (const row of grep.split("\n")) {
    const [from, line] = row.split("\0");
    if (!from || line === undefined || TYPE_ONLY.test(line)) continue;
    for (const m of line.matchAll(SPECIFIERS)) {
      const to = resolveSpecifier(from, m[1]!, known);
      if (to === null || to === from) continue;
      const set = by.get(to) ?? new Set<string>();
      set.add(from);
      by.set(to, set);
    }
  }
  return by;
}
