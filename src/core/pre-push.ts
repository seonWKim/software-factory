import { GENERATED_ATTR, floorHits, generatedFromCheckAttr } from "../shared/diff-gate.js"; import { type DiffStat, type FloorHit, diffStat, overSizeLimit, sizeDetail } from "../shared/diff-gate.js";
import { scopeViolations } from "../shared/policy.js";
import type { ProjectSettings } from "../shared/project-settings.js";
import type { Tier } from "../shared/types.js";

// The pre-push diff gates (design §4), one implementation for the worker's implement run and `session finish` (design
// §5, 2026-11-01). Each reads the branch through the caller's trusted git and returns what it found; the caller
// decides what a refusal does. Gates, not dials: the limits are the project's settings, unchanged.

/** One trusted git command in the run folder: its stdout; throws when git fails. */
export type TrustedGit = (args: string[]) => Promise<string>;

/** `git diff --numstat` printed something the size gate cannot read. */
export class NumstatError extends Error {}

/** Scope gate: the changed paths (against `baseSha`, three-dot, renames as delete plus add) `allowed` does not cover. */
export async function scopeGate(git: TrustedGit, baseSha: string, allowed: readonly string[], conflicts: readonly string[] = []): Promise<string[]> {
  return scopeViolations(await git(["diff", "--name-only", "-z", "--no-renames", `${baseSha}...HEAD`]), allowed, conflicts);
}

/** The empty blob's id (SHA-1 and SHA-256): an empty `info/attributes` marks nothing. */
const EMPTY_BLOB = new Set(["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"]);

/**
 * Whether the run folder's `$GIT_DIR/info/attributes` holds anything. `check-attr --source` still reads that file,
 * and it wins over the base tree's `.gitattributes`, so a branch could mark its own file generated through it.
 * `hash-object` reads the file without writing it; a missing file fails, an empty one gives the empty blob.
 */
async function localAttributes(git: TrustedGit): Promise<boolean> {
  const path = (await git(["rev-parse", "--git-path", "info/attributes"])).trim();
  const id = await git(["hash-object", "--no-filters", "--", path]).then((o) => o.trim(), () => "");
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id) && !EMPTY_BLOB.has(id);
}

/**
 * The `paths` the base commit marks generated (`linguist-generated` in its `.gitattributes`, design 04-pre-push-gates):
 * read with `check-attr --source=<baseSha>`, so a branch that marks its own file gets nothing left out. No global
 * attributes file is read, and a non-empty `info/attributes` in the run folder marks nothing. A failed read marks
 * nothing, so every file counts.
 */
async function generatedPaths(git: TrustedGit, baseSha: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  return localAttributes(git)
    .then((local) => (local ? "" : git(["-c", "core.attributesFile=/dev/null", "check-attr", "-z", `--source=${baseSha}`, GENERATED_ATTR, "--", ...paths])))
    .then(generatedFromCheckAttr, () => new Set<string>());
}

/**
 * The size gate's count of the branch diff `<baseSha>...<head>` (three-dot, renames found): the files the base marks
 * generated add no lines and no file but stay in `paths`. Throws NumstatError on numstat text it cannot read.
 */
async function branchStat(git: TrustedGit, baseSha: string, head = "HEAD"): Promise<DiffStat> {
  const numstat = await git(["diff", "--numstat", "-z", "-M", `${baseSha}...${head}`]);
  const read = (generated?: Set<string>): DiffStat => {
    try {
      return diffStat(numstat, generated);
    } catch (err) {
      throw new NumstatError(`git diff --numstat: ${err instanceof Error ? err.message : "unparsable"}`);
    }
  };
  const all = read();
  const generated = await generatedPaths(git, baseSha, all.paths);
  return generated.size === 0 ? all : read(generated);
}

/**
 * Size gate then floor check on the branch diff `<baseSha>...<head>`. `size`: the refusal text, or null within
 * `max_diff_lines` and `max_diff_files`. `floor`: changed paths under a floor above the item's tier, or null. `stat`:
 * the size gate's count. The one size rule for the pre-push gate, `session finish`, the Stop check and the mid-run watch.
 */
export async function diffGates(
  git: TrustedGit, baseSha: string, item: { tier: Tier | null }, s: Pick<ProjectSettings, "max_diff_lines" | "max_diff_files" | "floors">, head = "HEAD",
): Promise<{ size: string | null; floor: FloorHit[] | null; paths: string[]; stat: DiffStat }> {
  const stat = await branchStat(git, baseSha, head);
  const limits = { max_diff_lines: s.max_diff_lines, max_diff_files: s.max_diff_files };
  const hits = floorHits(stat.paths, s.floors, item.tier ?? 1);
  return { size: overSizeLimit(stat, limits) ? sizeDetail(stat, limits) : null, floor: hits.length > 0 ? hits : null, paths: stat.paths, stat };
}
