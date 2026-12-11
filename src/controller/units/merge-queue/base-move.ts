import type { TestSelectionConfig } from "../../../shared/checks.js";
import type { Run } from "../../../shared/types.js";
import type { Sandbox } from "../../../shared/sandbox.js";
import { canReadChangedFiles, canReadLocal } from "../../../shared/local-merge-sandbox.js";

/**
 * Whether a passed entry's check still holds after the base moved from `base_sha` (the base it was checked on) to
 * `tip` (design 10-event-driven, the merge queue). Code only: git on objects and the test graph, no test run, no agent.
 * It holds only when every one of these is so, and any doubt (a failed read, a missing graph, a run recorded as full)
 * answers `why`, a re-check:
 *  1. no file the new base commits changed is a hub, on the full list or under an always-run entry;
 *  2. the test files those files reach (`reachedTests`, the walk `selectTests` uses, on the new base's tree) are none
 *     of the test files the entry's merge check ran (`checked`, its recorded `test_selection`);
 *  3. the entry's branch (`head`) merges onto `tip` without a conflict;
 *  4. none of the files the branch changed is among the files the new base commits changed.
 * The trade-off: the landed tree can differ from the checked tree in files the entry's tests do not reach; the batched
 * full suite on main catches what this misses (design 03-risk).
 */
export async function baseMoveKeeps(spec: {
  d: { sandbox?: Sandbox }; repo: string; base_branch: string; selection: TestSelectionConfig | undefined;
  base_sha: string; tip: string; head: string; checked: { full: boolean; files: readonly string[] } | null;
}): Promise<{ keep: true } | { keep: false; why: string }> {
  const no = (why: string) => ({ keep: false as const, why });
  const { repo, selection: cfg, checked } = spec;
  const sandbox = spec.d.sandbox;
  if (!cfg) return no("no test selection configured");
  if (!checked || checked.full) return no("its check ran the whole test command or recorded no test files");
  if (!canReadLocal(sandbox) || !canReadChangedFiles(sandbox) || !sandbox.mergeCheck || !sandbox.localTreeGit) return no("the sandbox cannot read the base move");
  try {
    // Loaded here, not imported at the top: src/core/ is a legacy folder the kinds ratchet does not let a feature newly import from.
    const sel = await import("../../../core/test-selection.js");
    const changed = await sandbox.localChangedFiles({ repo, from: spec.base_sha, to: spec.tip });
    if (changed === null) return no("the files the base moved by could not be read");
    for (const p of changed) {
      const full = sel.fullReason(p, cfg);
      if (full) return no(full);
      if (cfg.always.some((a) => p === a || p.startsWith(a))) return no(`always-run file ${p} changed`);
    }
    // since_fork: the branch's own changes (three-dot), not the base's progress it has not merged yet.
    const fork = { repo, from: spec.base_sha, to: spec.head, since_fork: true };
    const own = await sandbox.localChangedFiles(fork);
    if (own === null) return no("the branch's changed files could not be read");
    const both = own.find((p) => changed.includes(p));
    if (both !== undefined) return no(`the branch and the new base both changed ${both}`);
    if (!(await sandbox.mergeCheck({ repo, head_sha: spec.head, base_sha: spec.tip })).mergeable) return no("the branch conflicts with the new base");
    const tree = await sandbox.localTreeGit({ repo, ref: spec.base_branch });
    if (tree === null || tree.commit !== spec.tip) return no("the base tree could not be read at the new tip");
    const reached = new Set((await sel.reachedTests(tree.git, changed, cfg)).tests);
    const hit = checked.files.find((f) => reached.has(f));
    return hit === undefined ? { keep: true } : no(`the new base changes a file that ${hit} reaches`);
  } catch (err) {
    return no(`a git or graph read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The test files a succeeded merge-check run recorded (`test_selection`), or null when it recorded none readable. */
export function checkedSelection(run: Run | undefined): { full: boolean; files: string[] } | null {
  const rec = run?.outcome?.status === "succeeded" ? ((run.outcome as { data: Record<string, unknown> }).data.test_selection as { full?: unknown; files?: unknown } | undefined) : undefined;
  return rec && typeof rec.full === "boolean" && Array.isArray(rec.files) ? { full: rec.full, files: rec.files.map(String) } : null;
}
