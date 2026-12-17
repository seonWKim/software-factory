// Sync before push for the implement run (design §4): the base merge, its conflict and resolve steps, and the
// `merge_conflict` failure. Split out of implement.run.ts so parallel items that change different parts of the
// run do not share one file.
import { type ModelClass, type CheckResult, commandText, failingTestFiles, IMPLEMENT_SCHEMA, NEEDS_HUMAN_MAX_CHARS, NEEDS_HUMAN_MAX_PATHS, type NeedsHuman, branchFor, isCovered, mergeAppendedConflicts, type ConflictFile, renderResolvePrompt, type Run, type WorkItem, type AgentRunSpec, type SandboxHandle } from "./legacy-imports.js";
import { MAX_CONFLICT_COMMITS, NO_HOOKS, RunFailure, WARM_FAILED, baseRefspec, gitIdentity, renderWorkItem, tail } from "../../support.js";
import type { Worker } from "../../runner.js";
import { type CheckFailureFields, checkFailureFields, conflictAsk, conflictRetryLines } from "./conflict-ask.js";
import { type EarlierResolve, checkTailLines, failingTestLines, lastSyncFailure, regenerateHint } from "../../../shared/resolve.js";
import { installStep } from "../../../shared/checks.js";
import { cachedInstall } from "../../../shared/install-cache.js";
import { differs, unmerged } from "./implement-checks.js";
import { freeMigrationStamps, nextMinute, takenStamps } from "../../../shared/migration-stamps.js";
import { clashReason } from "../../../shared/migration-clash.js";
import { rebuildGenerated, takeGenerated } from "../../generated.js";

/**
 * Fetches origin/<base> into the clone from the factory repo (never the clone's own remote, design §5) and
 * returns its SHA. The base may only move forward from the base the sandbox resolved before any agent ran.
 */
async function fetchBase(w: Worker, item: WorkItem, handle: SandboxHandle, trustedBaseSha: string): Promise<string> {
  const { repo } = w.cfg;
  const fresh = await w.route(item).sandbox.updateBase({ repo: repo.path, base_ref: repo.base_branch });
  await w.git(handle, ["fetch", "--quiet", "--no-tags", repo.path, baseRefspec(w.cfg, w.route(item).local)]);
  const baseSha = (await w.git(handle, ["rev-parse", "--verify", "--end-of-options", `origin/${repo.base_branch}^{commit}`])).trim();
  if (baseSha !== fresh) throw new RunFailure("untrusted_base", "the clone's base does not match the factory repo's");
  if (baseSha !== trustedBaseSha) {
    const forward = await w.gitRaw(handle, ["merge-base", "--is-ancestor", trustedBaseSha, baseSha]);
    if (forward.exit_code !== 0) throw new RunFailure("untrusted_base", "the fetched base does not contain the base resolved before the run");
  }
  return baseSha;
}

/**
 * Merge before the builder (design §4, decided 2026-12-13): the factory merges the fetched base into the branch
 * in its own git, outside the agent's sandbox, so a base change under `.claude/` (read-only for the builder)
 * is in place before the builder starts. A clean merge is committed (`merged`: the caller moves its start past
 * it, so it is not the builder's commit). `conflicts`: every file the merge conflicted in, which the scope gate lets
 * through as syncBase's are; `left`: those the builder resolves. A conflict of only appended lines is merged in code
 * and committed the same way, so none is left. Other conflicts stay in the working tree for the builder; one inside
 * `.claude/` aborts the merge and asks the owner.
 */
export async function mergeBaseFirst(
  w: Worker, item: WorkItem, handle: SandboxHandle, trustedBaseSha: string,
): Promise<{ merged: boolean; baseSha: string; conflicts: string[]; left: string[] } | { needs_human: NeedsHuman }> {
  const baseRef = `origin/${w.cfg.repo.base_branch}`;
  const baseSha = await fetchBase(w, item, handle, trustedBaseSha);
  await renameClashingMigrations(w, item, handle, baseSha);
  const ancestor = await w.gitRaw(handle, ["merge-base", "--is-ancestor", baseSha, "HEAD"]);
  if (ancestor.exit_code === 0) return { merged: false, baseSha, conflicts: [], left: [] };
  if (ancestor.exit_code !== 1) throw new RunFailure("git_failed", `git merge-base: ${ancestor.stderr.trim()}`, true);
  const { conflicts, left, taken } = await mergeIn(w, handle, baseSha, mergeMessage(w, item, baseSha), gitIdentity(w.cfg.agent_git_identity));
  if (left.length === 0) return { merged: true, baseSha, conflicts, left };
  const locked = conflicts.filter((f) => f === ".claude" || f.startsWith(".claude/"));
  if (locked.length > 0) {
    await w.gitRaw(handle, [...NO_HOOKS, "merge", "--abort"]);
    return { needs_human: {
      reason: `merging ${baseRef} into the branch conflicts in files the builder may not change: ${locked.join(", ")}`.slice(0, NEEDS_HUMAN_MAX_CHARS),
      question: `Merge ${baseRef} into the branch outside the sandbox, resolve ${locked.join(", ")}, then reply with /retry.`.slice(0, NEEDS_HUMAN_MAX_CHARS),
    } };
  }
  await w.recordConflicts(item, baseSha, conflicts);
  if (taken.length > 0) {
    // The builder's commit would finish this merge with the generated files on the branch side and no rebuild: leave the merge to syncBase.
    await w.gitRaw(handle, [...NO_HOOKS, "merge", "--abort"]);
    return { merged: false, baseSha, conflicts: [], left: [] };
  }
  return { merged: false, baseSha, conflicts, left };
}

/**
 * Renames the migrations this branch adds whose timestamp main already uses (design 04-pre-push-merge-gates,
 * 2026-12-15), before the base merge: each moves with its test to the next free minute (`freeMigrationStamps`, as
 * triage does), the old path is rewritten in every file the branch changed, and one commit holds it all. A migration
 * main has at the same path is never moved. One item comment records it (marked by item and old path, so a second run adds none). A rename that cannot be done
 * cleanly fails the run with the merge queue's clash text; nothing is pushed.
 */
export async function renameClashingMigrations(w: Worker, item: WorkItem, handle: SandboxHandle, baseSha: string): Promise<void> {
  const lines = async (args: string[]) => (await w.git(handle, args)).split("\n").filter(Boolean);
  const main = takenStamps(await lines(["ls-tree", "-r", "--name-only", baseSha, "--", "src/"]));
  const fork = (await w.git(handle, ["merge-base", "HEAD", baseSha])).trim();
  const added = [...takenStamps(await lines(["diff", "--diff-filter=A", "--name-only", fork, "HEAD"])).values()];
  if (added.length === 0) return;
  const { renames } = freeMigrationStamps({ allowed_paths: added }, main);
  if (renames.size === 0) return;
  const clash = added.map((path) => ({ path, stamp: [...takenStamps([path]).keys()][0]! })).find((c) => renames.has(c.path))!;
  const owner = main.get(clash.stamp)!;
  const fail = (): RunFailure => new RunFailure("migration_clash", clashReason(clash.path, clash.stamp, `\`${owner}\` on \`${w.cfg.repo.base_branch}\``, nextMinute(clash.stamp)).slice(0, 500));
  try {
    const changed = await lines(["diff", "--name-only", "--diff-filter=d", fork, "HEAD"]);
    for (const [from, to] of renames) {
      if ((await w.gitRaw(handle, ["cat-file", "-e", `HEAD:${from}`])).exit_code !== 0) throw new Error(`${from} is missing`);
      await w.git(handle, ["mv", "--", from, to]);
    }
    const io = w.mergeIO(handle);
    for (const old of changed) {
      const path = renames.get(old) ?? old;
      const text = await io.stage(path, 0);
      if (text === null) throw new Error(`${path} cannot be read`);
      let next = text;
      for (const [from, to] of renames) next = next.split(from).join(to);
      if (next !== text) await io.write(path, next);
    }
    await w.gitWith(handle, [...NO_HOOKS, "commit", "--quiet", "-m", `Rename migrations whose timestamp ${baseSha.slice(0, 8)} already uses`], gitIdentity(w.cfg.agent_git_identity));
  } catch (err) {
    w.d.log.warn("migration rename failed", { work_item_id: item.id, error: String(err) });
    throw fail();
  }
  const body = ["## Factory sync check: migration renamed", "", `Main (\`${w.cfg.repo.base_branch}\`) already uses these migration timestamps, so the sync renamed them before merging:`, "",
    ...[...renames].filter(([from]) => from.endsWith(".migration.ts")).map(([from, to]) => `- \`${from}\` → \`${to}\` (timestamp held by \`${main.get([...takenStamps([from]).keys()][0]!)}\` on main)`)].join("\n");
  await w.comment(item, { pr: null, body, marker: `<!-- factory:migration-rename:${item.id}:${clash.path} -->` });
}

function mergeMessage(w: Worker, item: WorkItem, baseSha: string): string {
  return `Merge origin/${w.cfg.repo.base_branch} (${baseSha.slice(0, 8)}) into ${branchFor(item, w.cfg.branch_prefix)}`;
}

/**
 * The base merge both mergeBaseFirst and syncBase start with: merges `baseSha` into the branch with a merge
 * commit, hooks off. Clean: committed, no conflicts. Only appended lines on both sides (issue #297): merged in
 * code, base lines first, and committed, so `left` is empty while `conflicts` names the files. Generated files
 * (design 05-merge-conflict) take the branch side (`taken`); when nothing else is left, `generated_command` runs and
 * the merge is committed. Otherwise the other conflicts stay in the working tree and `left` holds them.
 */
async function mergeIn(
  w: Worker, handle: SandboxHandle, baseSha: string, message: string, identity: Record<string, string>,
): Promise<{ conflicts: string[]; left: string[]; taken: string[] }> {
  const merge = await w.gitRaw(handle, [...NO_HOOKS, "merge", "--no-ff", "--no-edit", "-m", message, baseSha], identity);
  if (merge.exit_code === 0) return { conflicts: [], left: [], taken: [] };
  const conflicts = await unmerged(w, handle);
  if (conflicts.length === 0) throw new RunFailure("git_failed", `git merge: ${merge.stderr.trim()}`, true);
  const { taken, rest } = await takeGenerated(w, handle, conflicts);
  if (rest.length === 0 || await mergeAppendedConflicts(w.mergeIO(handle), rest)) {
    await rebuildGenerated(w, handle, taken);
    await w.gitWith(handle, [...NO_HOOKS, "commit", "--no-edit"], identity);
    return { conflicts, left: [], taken };
  }
  return { conflicts, left: rest, taken };
}

/**
 * Sync before push (design §4, decided 2026-11-01): fetches origin/<base> after the implementer exited and
 * merges that commit into the branch with a merge commit (never a rebase, never a force push). A conflict
 * gets an agent step in the same run to resolve the files; the worker, not the agent, then decides: no
 * unmerged paths, a working tree that matches what will be committed, no conflict markers, a passing test
 * command and HEAD unmoved by it. A failed step is retried once in the same run as a resolve step
 * (decision changed 2026-11-02): the worker puts the branch back on the implementer's last commit, merges
 * again and runs the resolve prompt, under the same checks. A resumed run (design §5 Restarts) runs only that
 * resolve step. Not resolved: `merge_conflict`, with the branch back on the implementer's last commit, which `keep`
 * keeps on the wip branch (design §5 Restarts), or a needs_human ask when the retry's checks failed only on test files outside allowed_paths (conflict-ask.ts). Returns the merged-in base SHA, the one every pre-push check diffs against, and the
 * conflicting files, which the scope gate lets through. Git hooks are off for the merge and the commit: the agent's writable git dir could have planted one.
 */
export async function syncBase(
  w: Worker,
  run: Run,
  item: WorkItem,
  handle: SandboxHandle,
  signal: AbortSignal,
  gitDir: string,
  dirs: string,
  trustedBaseSha: string,
  model: ModelClass,
  resumed: boolean, // a resumed run (design §5 Restarts): one resolve step only
  keep: (err: RunFailure, head: string, conflicts: string[]) => Promise<RunFailure>, // keeps head on the wip branch
): Promise<{ baseSha: string; merged: boolean; conflicts: string[] } | { needs_human: NeedsHuman }> {
  const baseRef = `origin/${w.cfg.repo.base_branch}`;
  const baseSha = await fetchBase(w, item, handle, trustedBaseSha);
  await renameClashingMigrations(w, item, handle, baseSha);

  const ancestor = await w.gitRaw(handle, ["merge-base", "--is-ancestor", baseSha, "HEAD"]);
  if (ancestor.exit_code === 0) return { baseSha, merged: false, conflicts: [] };
  if (ancestor.exit_code !== 1) throw new RunFailure("git_failed", `git merge-base: ${ancestor.stderr.trim()}`, true);
  const fork = (await w.git(handle, ["merge-base", "HEAD", baseSha])).trim();
  // The implementer's last commit: a failed conflict step is retried from here.
  const tip = (await w.git(handle, ["rev-parse", "HEAD"])).trim();

  const identity = gitIdentity(w.cfg.agent_git_identity);
  const branch = branchFor(item, w.cfg.branch_prefix);
  const message = mergeMessage(w, item, baseSha);
  const { conflicts: all, left: conflicts, taken } = await mergeIn(w, handle, baseSha, message, identity);
  // Merged in code (only appended lines): no agent step, and no recorded conflict, so no learned weight. The
  // pre-push gates and checks still run on the merged tree.
  if (conflicts.length === 0) {
    if (all.length > 0) w.d.log.info("merge conflict merged in code: only appended lines or generated files", { run_id: run.id, files: all.join(", ") });
    return { baseSha, merged: true, conflicts: all };
  }
  // `conflicts` are the files the agent merges; `all` also holds the generated ones, which the scope gate lets through.
  await w.recordConflicts(item, baseSha, all);
  const step = { run, item, handle, signal, gitDir, dirs, baseSha, conflicts, taken, identity, model };
  const failed = async (files: string[], why: string, transcript: string, fields?: CheckFailureFields) => {
    await restartMerge(w, handle, tip, branch);
    return mergeConflict(w, run, item, files, why, transcript, resumed, (e) => keep(e, tip, files), fields);
  };
  const resolvable = await w.roleSpec("resolve").then(() => true, () => false);
  if (resumed) {
    if (!resolvable) return failed(conflicts, "no resolve prompt for a resumed run", "");
    // The earlier run's failing tests, output tail and regenerate command (design 05-merge-conflict).
    const earlierFailure = lastSyncFailure(await w.d.store.listRuns(item.id), run.id);
    const only = await resolveStep(w, step, baseRef, conflicts, "", earlierFailure);
    if (only.failure !== null) return failed(conflicts, `the resolve step failed: ${only.failure}`, only.transcript, only.fields);
    return commitSync(w, handle, baseSha, all, only.pending, identity);
  }
  const touched = (await w.git(handle, [
    "log", "--no-merges", `--max-count=${MAX_CONFLICT_COMMITS}`, "--format=%H %s", `${fork}..${baseSha}`, "--", ...conflicts,
  ])).split("\n").filter(Boolean).map((l) => `- ${l.slice(0, 8)} ${l.slice(41)}`);
  const first = await conflictStep(w, step, "merge", {
    prompt: [
      renderWorkItem(item, { includeSpec: true }),
      "## Merge conflicts",
      "",
      `The factory merged \`${baseRef}\` (${baseSha.slice(0, 8)}) into this branch before pushing, and the merge conflicts. Your work is already committed. Resolve the conflicts so both the base's changes and this work item's changes are kept: read the base commits listed below (\`git show <sha>\`) to see what the base intended. Remove every conflict marker, then \`git add\` each resolved file. Do not commit, abort the merge, rebase, reset or force anything: the factory checks that no unmerged paths remain, runs the tests and commits the merge. Change nothing beyond what the resolution needs. The allowed paths still apply; a change outside them blocks the push. Migrations: name and place each migration by the repository's own migration naming rule. When both sides add a migration that clashes under that rule, keep the base's migration as it is and rename ours to the next free name the rule allows.`,
      "",
      "Conflicting files:",
      ...conflicts.map((f) => `- \`${f}\``),
      "",
      `Base commits since this branch forked that touched them${touched.length === MAX_CONFLICT_COMMITS ? ` (newest ${MAX_CONFLICT_COMMITS})` : ""}:`,
      ...(touched.length ? touched : ["- (none found)"]),
    ].join("\n"),
    output_schema: IMPLEMENT_SCHEMA,
  });
  if (first.failure === null) return commitSync(w, handle, baseSha, all, first.pending, identity);

  // Retry as a resolve step (decision changed 2026-11-02): same run, nothing pushed in between.
  if (!resolvable) return failed(conflicts, `${first.failure} (no resolve prompt for a retry)`, first.transcript);
  await restartMerge(w, handle, tip, branch);
  const again = await w.gitRaw(handle, [...NO_HOOKS, "merge", "--no-ff", "--no-edit", "-m", message, baseSha], identity);
  if (again.exit_code === 0) return { baseSha, merged: true, conflicts: [] };
  const afterMerge = await unmerged(w, handle);
  if (afterMerge.length === 0) throw new RunFailure("git_failed", `git merge: ${again.stderr.trim()}`, true);
  const retaken = await takeGenerated(w, handle, afterMerge);
  const left = retaken.rest;
  if (left.length === 0) {
    await rebuildGenerated(w, handle, retaken.taken, signal);
    return commitSync(w, handle, baseSha, all, true, identity);
  }
  const second = await resolveStep(w, { ...step, conflicts: left, taken: retaken.taken }, baseRef, left, ["", "## Earlier attempt in this run", "", `A first resolution step failed the factory's checks: ${first.failure}. The branch was put back on the work item's last commit and the base merged again, so the conflicts above are fresh. You do not need to stage or commit; the factory stages the conflicting files and tracked changes, then checks and commits the merge.`,
    ...(await conflictRetryLines(w, first.checks)),
  ].join("\n"));
  if (second.failure !== null) {
    const ask = conflictAsk(second.checks, { failingTestFiles, covered: (p) => isCovered(p, item.allowed_paths), grantable: (ps) => w.live.autoGrantable(item.project, ps), maxPaths: NEEDS_HUMAN_MAX_PATHS, maxChars: NEEDS_HUMAN_MAX_CHARS });
    if (ask) return { needs_human: ask };
    return failed(left, `${first.failure}; the retry as a resolve step failed too: ${second.failure}`, second.transcript, second.fields ?? first.fields);
  }
  return commitSync(w, handle, baseSha, all, second.pending, identity);
}

/** The resolve step on a conflicted merge: the resolve prompt with each conflicting file's text, then `earlier`. */
async function resolveStep(w: Worker, step: Parameters<typeof conflictStep>[1], baseRef: string, conflicts: string[], earlier: string, earlierFailure: EarlierResolve | null = null) {
  const files: ConflictFile[] = [];
  for (const path of conflicts) {
    const r = await w.d.sandbox.exec(step.handle, ["cat", "--", path], { env: w.d.toolEnv });
    files.push({ path, text: r.exit_code === 0 ? r.stdout : "" });
  }
  return conflictStep(w, step, "resolve", {
    prompt: [renderResolvePrompt(step.item, baseRef, files, "", earlierFailure), earlier].filter(Boolean).join("\n"),
    output_schema: IMPLEMENT_SCHEMA,
  });
}

/** Commits a resolved, checked merge that is still pending (the agent may have committed it already). */
async function commitSync(
  w: Worker,
  handle: SandboxHandle,
  baseSha: string,
  conflicts: string[],
  pending: boolean,
  identity: Record<string, string>,
): Promise<{ baseSha: string; merged: boolean; conflicts: string[] }> {
  if (pending) await w.gitWith(handle, [...NO_HOOKS, "commit", "--no-edit"], identity);
  return { baseSha, merged: true, conflicts };
}

/**
 * Puts the branch back on the implementer's last commit with a clean index and working tree, whatever the
 * failed conflict step did (staged, committed, aborted, switched branch, set index bits). Ignored files stay.
 */
async function restartMerge(w: Worker, handle: SandboxHandle, tip: string, branch: string): Promise<void> {
  await w.git(handle, ["read-tree", tip]);
  await w.git(handle, [...NO_HOOKS, "checkout", "--quiet", "-f", "-B", branch, tip]);
  await w.git(handle, [...NO_HOOKS, "reset", "--quiet", "--hard", tip]);
  await w.git(handle, [...NO_HOOKS, "clean", "-ffdq"]);
}

/**
 * One agent step on a conflicted merge, then the worker's checks. `merge` (the implement prompt): the agent
 * stages its resolution. `resolve` (the retry): the worker stages the conflicting files and tracked changes.
 * Checks: no unmerged paths, the merge not aborted, nothing unstaged or uncommitted, no conflict markers in the
 * conflicting files, the test command passes and HEAD did not move during it. Returns the first failed
 * check in words, or null; `pending` says whether the merge still needs its commit.
 */
async function conflictStep(
  w: Worker,
  s: {
    run: Run; item: WorkItem; handle: SandboxHandle; signal: AbortSignal; gitDir: string; dirs: string;
    baseSha: string; conflicts: string[]; taken: string[]; identity: Record<string, string>; model: ModelClass;
  },
  name: "merge" | "resolve",
  spec: Pick<AgentRunSpec, "prompt" | "output_schema">,
): Promise<{ failure: string | null; pending: boolean; transcript: string; checks: CheckResult | undefined; fields: CheckFailureFields | undefined }> {
  const { run, item, handle, signal, conflicts } = s;
  const result = await w.agent(run, item, handle, signal, {
    ...spec,
    ...(name === "resolve" ? { role: "resolve" as const } : {}),
    model_class: s.model,
    writable_paths: [s.gitDir],
    env_allowlist: s.identity,
  }, name);
  await w.distrustAgentGit(handle, s.dirs);
  const done = (failure: string | null, pending = false, checks?: CheckResult, fields?: CheckFailureFields) => ({ failure, pending, transcript: result.transcript, checks, fields });

  const pending = (await w.gitRaw(handle, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).exit_code === 0;
  if (name === "resolve" && pending) {
    await w.git(handle, ["add", "-u"]);
    // A conflicting file the resolution deleted (modify/delete) is staged by `add -u` and matches no path any
    // more, which `add` rejects: pass only the conflicting paths still in the index or the working tree.
    const kept = (await w.git(handle, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...conflicts])).split("\0").filter(Boolean);
    if (kept.length > 0) await w.git(handle, ["add", "-A", "--", ...kept]);
  }
  const left = await unmerged(w, handle);
  if (left.length > 0) return done(`unmerged paths remain after the resolution step: ${left.join(", ")}`);
  if (!pending) {
    // The agent committed or aborted the merge itself; only a branch that contains the base may go on.
    const has = await w.gitRaw(handle, ["merge-base", "--is-ancestor", s.baseSha, "HEAD"]);
    if (has.exit_code !== 0) return done("the merge was aborted during the resolution step");
  }
  // The tests run on the working tree but the commit takes the index (or the agent already committed): both
  // must match the working tree for tracked files, or the push could carry content the tests never saw.
  const unstaged = await differs(w, handle, ["diff", "--quiet"]);
  const uncommitted = !pending && (await differs(w, handle, ["diff", "--cached", "--quiet"]));
  if (unstaged || uncommitted) {
    return done(`the resolution left changes ${unstaged ? "not staged" : "not committed"}, so the tests would not see what is pushed`);
  }
  const markers = await w.gitRaw(handle, ["grep", "--cached", "-l", "-E", "^(<<<<<<<|>>>>>>>)( |$)", "--", ...conflicts]);
  if (markers.exit_code === 0) return done(`conflict markers left in: ${markers.stdout.trim().split("\n").join(", ")}`);
  if (markers.exit_code !== 1) throw new RunFailure("git_failed", `git grep: ${markers.stderr.trim()}`, true);

  // The generated files take the branch side and are rebuilt from the resolution, before the checks see them.
  if (pending) await rebuildGenerated(w, handle, s.taken, signal);
  // The check list (design §4): one list everywhere, stopping at the first failure.
  const head = (await w.git(handle, ["rev-parse", "HEAD"])).trim();
  const checks = await w.runCheckList(run, handle, signal);
  if (checks.failed) {
    const fields = await checkFailureFields(w, checks.failed);
    const hint = regenerateHint(fields.failing_tests, checks.failed.tail);
    const named = fields.failing_tests.length > 0 ? `; failing tests: ${fields.failing_tests.join(", ")}` : "";
    return done(`tests failed after the resolution (\`${commandText(checks.failed.command)}\` ${checks.failed.how})${named}${hint ? `; ${hint}` : ""}`, false, checks.failed, fields);
  }
  // The checks run repo code: they must not have moved HEAD or finished the merge itself.
  const now = (await w.git(handle, ["rev-parse", "HEAD"])).trim();
  if (now !== head) return done(`HEAD moved from ${head.slice(0, 8)} to ${now.slice(0, 8)} during the tests`);
  return done(null, pending);
}

/** The `merge_conflict` failure: `keep` keeps the commits on the wip branch, then a comment names the files and that branch. */
async function mergeConflict(
  w: Worker, run: Run, item: WorkItem, conflicts: string[], why: string, transcript: string, resumed: boolean, keep: (err: RunFailure) => Promise<RunFailure>,
  fields?: CheckFailureFields,
): Promise<never> {
  // The files go into the failed outcome as `conflicts` too: the improver's hotspot count reads only that (design §7).
  // A failed check also stores its failing tests and its own output tail (egress-scanned; the same form as checks_failed).
  const extra = { output_tail: tail(transcript), conflicts, ...(fields ? { failing_tests: fields.failing_tests, check_output_tail: fields.output_tail } : {}) } as RunFailure["extra"];
  const failure = new RunFailure("merge_conflict", `${why}; conflicting files: ${conflicts.join(", ")}`.slice(0, 500), false, extra);
  const kept = await keep(failure);
  const base = w.cfg.repo.base_branch;
  const body = [
    "## Factory sync check: push blocked",
    "",
    `Before pushing, the implement run merged \`origin/${base}\` into the branch and the merge conflicted. ${resumed ? "The run resumed from its wip branch and its resolve step could not resolve the conflict" : "The conflict could not be resolved, also after a retry as a resolve step"}: ${why}.`,
    "",
    kept.extra.wip ? `Nothing was pushed to the change's branch. The commits are kept on the wip branch \`${kept.extra.wip.branch}\`; the retry resolves the conflict on them. Conflicting files:` : "Nothing was pushed. Conflicting files:",
    "",
    ...conflicts.map((f) => `- \`${f}\``),
    ...failingTestLines(fields?.failing_tests ?? []),
    ...checkTailLines(fields?.output_tail),
  ].join("\n");
  await w.comment(item, { pr: null, body, marker: `<!-- factory:merge-conflict:${run.id} -->` });
  throw kept;
}

/**
 * The install step after the base merge (design 04-pre-push-gates): when the merge from `before` (the implementer's
 * last commit) to HEAD changed `package.json` or `package-lock.json`, the install step runs again on the merged
 * result, the same one the resolve and merge-check runs use (`installStep` through the run-side install cache), before
 * any check. A failed install is an infra failure (`warm_failed`) naming the command; no check runs.
 */
export async function installAfterMerge(
  w: Worker, run: Run, item: WorkItem, handle: SandboxHandle, signal: AbortSignal, before: string,
): Promise<void> {
  const changed = await w.git(handle, ["diff", "--name-only", before, "HEAD", "--", "package.json", "package-lock.json"]);
  if (changed.trim() === "") return;
  const round = await installStep(
    w.cfg.repo, async (commands) => w.runCheckList(run, handle, signal, { commands }), (go) => cachedInstall(w, handle, go),
  );
  const f = round?.failed;
  if (f) throw new RunFailure(WARM_FAILED, `install \`${commandText(f.command)}\` ${f.how} after merging the base (${item.id}); no check ran`, true, f.tail ? { output_tail: f.tail } : {});
}
