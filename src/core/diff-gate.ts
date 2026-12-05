import type { Floor } from "../shared/policy.js";
import type { ProjectSettings } from "./settings.js";
import type { Tier } from "../shared/types.js";

// Pre-push diff gates (design §4): size limit and floor check on the files a branch really changes.
// Pure: same input, same output. The worker runs git; these functions only read its output.

/** Defaults for `max_diff_lines` and `max_diff_files` when factory.config.json leaves them out. */
export const DIFF_LIMIT_DEFAULTS = { max_diff_lines: 1500, max_diff_files: 40 } as const;

export interface DiffStat {
  /** Added plus deleted lines over all text files. A binary file adds zero. */
  lines: number;
  /** Changed files. A rename (old → new) is one file; a binary file is one file. */
  files: number;
  /** Every path the diff touches, sorted and without duplicates. A rename gives both its old and new path. */
  paths: string[];
  /** The changed paths left out of `lines` and `files` because the base marks them generated, sorted. Still in `paths`. */
  generated: string[];
}

const ENTRY = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;

/**
 * Parses `git diff --numstat -z`. Each entry is `<added>\t<deleted>\t<path>\0`, or, for a rename or copy,
 * `<added>\t<deleted>\t\0<old>\0<new>\0`. A binary file shows `-` for both counts. An entry whose (new) path is in
 * `generated` adds no lines and no file, and is listed in `generated`; its paths stay in `paths`.
 */
export function diffStat(numstatZ: string, generated: ReadonlySet<string> = new Set()): DiffStat {
  const tokens = numstatZ.split("\0");
  const paths = new Set<string>();
  const skipped = new Set<string>();
  let lines = 0;
  let files = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "") continue;
    const m = ENTRY.exec(tok);
    if (!m) throw new Error(`unexpected numstat entry: ${JSON.stringify(tok.slice(0, 80))}`);
    const [, added, deleted, path] = m as unknown as [string, string, string, string];
    let target = path;
    if (path === "") {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (!from || !to) throw new Error("truncated numstat rename entry");
      paths.add(from);
      paths.add(to);
      target = to;
      i += 2;
    } else {
      paths.add(path);
    }
    if (generated.has(target)) {
      skipped.add(target);
      continue;
    }
    files++;
    lines += (added === "-" ? 0 : Number(added)) + (deleted === "-" ? 0 : Number(deleted));
  }
  return { lines, files, paths: [...paths].sort(), generated: [...skipped].sort() };
}

export type DiffLimits = Pick<ProjectSettings, "max_diff_lines" | "max_diff_files">;

/** Whether the diff is over either limit. Exactly at a limit passes. */
export function overSizeLimit(stat: Pick<DiffStat, "lines" | "files">, limits: DiffLimits): boolean {
  return stat.lines > limits.max_diff_lines || stat.files > limits.max_diff_files;
}

/** The run's failure detail and issue text for an over-limit diff: both counts, both limits and the generated files left out. */
export function sizeDetail(stat: Pick<DiffStat, "lines" | "files"> & Partial<Pick<DiffStat, "generated">>, limits: DiffLimits): string {
  const left = stat.generated?.length ? `, not counting ${stat.generated.length} generated files (${stat.generated.join(", ")})` : "";
  return (
    `the diff changes ${stat.lines} lines (limit max_diff_lines = ${limits.max_diff_lines}) ` +
    `in ${stat.files} files (limit max_diff_files = ${limits.max_diff_files})${left}`
  );
}

/** The git attribute that marks a file generated, read from the base commit's `.gitattributes`. */
export const GENERATED_ATTR = "linguist-generated";

/**
 * Parses `git check-attr -z <attr> -- <paths>`: `<path>\0<attr>\0<value>\0` per path. A path is generated when the
 * attribute is set (`set` or `true`); `unset`, `unspecified`, `false` or any other value is not.
 */
export function generatedFromCheckAttr(outZ: string): Set<string> {
  const t = outZ.split("\0");
  const out = new Set<string>();
  for (let i = 0; i + 2 < t.length; i += 3) if (t[i + 2] === "set" || t[i + 2] === "true") out.add(t[i]!);
  return out;
}

export interface FloorHit {
  path: string;
  /** The highest floor tier whose prefix the path is under. */
  tier: Tier;
}

/**
 * The changed paths under a floor whose tier is above `itemTier`, each with the tier it needs, sorted by
 * path. Empty means the floors allow the push. A path is under a floor when it starts with the prefix
 * (so a file prefix like `factory.config.json` matches that file).
 */
export function floorHits(paths: readonly string[], floors: readonly Floor[], itemTier: Tier): FloorHit[] {
  const hits: FloorHit[] = [];
  for (const path of [...new Set(paths)].sort()) {
    let need: Tier | null = null;
    for (const f of floors) if (path.startsWith(f.prefix) && (need === null || f.tier > need)) need = f.tier;
    if (need !== null && need > itemTier) hits.push({ path, tier: need });
  }
  return hits;
}

/** The tier a floor block needs: the highest tier among its hits. */
export function requiredTier(hits: readonly FloorHit[]): Tier | null {
  return hits.reduce<Tier | null>((max, h) => (max === null || h.tier > max ? h.tier : max), null);
}
