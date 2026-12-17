// The merge-check run (RFC 0015 §7 Merge queue, M8): checks a merge queue entry as it will land. No agent, no push,
// no forge call. In a fresh run folder at the base it merges the branches of the entries ahead and then this
// change's branch, in queue order, and runs the install command (through the run-side install cache, design
// 05-sandbox) and then the checks on the result, then the UI check
// (`repo.ui_check`, design §4) when the merged result changes one of its paths. A conflict or a failing check is a
// result (`red`), not a run failure: the merge queue decides. Git and sandbox errors fail the run. A failing check's
// red result names the failing tests and keeps the output tail, as the implement run's `checks_failed` does.
// A failing check list whose output names failing test files reruns only those files once, with the same command
// (design §4), or, naming only Gradle tests, only their classes with `--tests` (design 10-event-driven); a passing rerun goes on, and the green result lists the flaky tests for the improve report (design §7).
// A failing UI check runs once more on the base alone, in a fresh checkout at the checked base: when the base fails
// it too, the result is `base_red` (red main, design 03-risk), not this change's failing checks. A UI check's
// failure always keeps an output tail: with no output, its reason (a command that could not run, its exit).
// With `repo.test_selection` (design 04-pre-push-gates, test tiers), the test command runs on the test files the
// merged result's diff from the base reaches, plus the always-run list; a change to a global file runs it whole. Every
// other check (typecheck) runs whole. The result records the selection (`test_selection`).
// The batched full suite on main (design 03-risk) is a merge-check run too (`full_suite` in its input): it merges no
// branch, checks out the tip the controller pinned, runs the whole check list (no selection, the same one rerun of
// failing test files) and the UI check when the controller said so, with no rerun on the base: the tip is the base.
// A batch check (design 10-event-driven, 2026-12-11) is a run whose key carries `:batch:`: the merge queue puts up to 5
// entries in it. A branch that conflicts is dropped (merge aborted) and named in the result (`dropped`, with its
// files; `included`, the branches merged), and the checks run once on the rest; no branch left is a red `conflict`.
// With `repo.check_tz` (design §4), every command here (install, checks, UI check, base UI rerun) runs with TZ set to
// that zone, so a test that passes only in the machine's zone fails before merge; absent, no TZ is set.
// Install and checks run on the project's Node major (.nvmrc, else package.json engines; node-version.ts); a project
// whose Node is not installed fails the run with checks_env rather than checking on another Node. A project naming a
// JDK major (the root .java-version, else the Gradle toolchain of the shallowest build file naming one, in any folder;
// jdk-version.ts) fails the run with checks_env when the worker's JDK has another major or there is none, or when two
// build files name different majors, rather than checking on another JDK.
// A queue entry's check (not the full suite) asks the sandbox for the merge queue's lane (design 05-sandbox-pool.md,
// Lanes): the `pool` plugin's reserved folder, reset to the base for each check and keeping node_modules, so the
// install step runs only when the merged result's package.json or package-lock.json differ from what it kept
// (installKept). `destroy` says whether the run failed and whether its install passed, so the folder keeps or drops it.
// Every result of a queue entry's check lists the item's gate grants (`gate_grants`, design 03-risk, 2026-12-05).

import { NO_HOOKS, RunFailure, failingTestNames, gitIdentity } from "../../support.js";
import type { Worker } from "../../runner.js";
import { DEFAULT_TIMEOUTS, defineRunKind, type RunCall } from "../../run-kind.js";
import { cachedInstall } from "../../../shared/install-cache.js";
import { bothChangedSources, generatedCommand, onlyGenerated, takeGenerated } from "../../generated.js";
import { type NodeChoice, chooseNode, offNode, onNode, projectNode } from "./node-version.js";
import { checkJdk, projectJdk } from "./jdk-version.js";
import { installKept } from "./kept-install.js";
import { BaseBehindOrigin, type FolderEnd, MERGE_QUEUE_LANE } from "../../../shared/sandbox.js";

/** The check helpers the runner hands this run (core/checks.ts), so the run imports none of them. */
export interface MergeCheckTools {
  checkCommands(repo: Worker["cfg"]["repo"]): GateEntry[];
  /** The install step (design 04-gate-commands): `repo.install_commands`, else `repo.install_command` through `cache`. */
  installStep<R>(repo: Worker["cfg"]["repo"], run: (commands: GateEntry[]) => Promise<R>, cache: (install: () => Promise<R>) => Promise<R | null>): Promise<R | null>;
  failingTestFiles(text: string): string[];
  withTestFiles(cmd: GateEntry, files: readonly string[]): GateEntry;
  /** The entry a check result ran (its argv, in its folder when it had one). */
  ranEntry(r: Failed): GateEntry;
  /** A command as it is shown: its argv, then `(in <dir>/)` for a folder entry. */
  commandText(cmd: GateEntry): string;
  /** The check list with the test command narrowed to the tests the diff `baseSha...HEAD` reaches (design 04-pre-push-gates). */
  selectedChecks(
    repo: Worker["cfg"]["repo"], commands: readonly GateEntry[], git: (args: string[]) => Promise<string>, baseSha: string, log: (line: string) => void,
  ): Promise<{ commands: GateEntry[]; selection: { full: boolean; files?: string[]; reason: string } | null }>;
}

type CheckRound = Awaited<ReturnType<Worker["runCheckList"]>>;
type GateEntry = NonNullable<Worker["cfg"]["repo"]["check_commands"]>[number];
type Failed = { command: string[]; dir?: string; how: string; tail: string; failing_tests?: string[] };

/** The env every merge-check command runs with: TZ from `repo.check_tz`, else nothing added. */
const checkEnv = (w: Worker): Record<string, string> => (w.cfg.repo.check_tz ? { TZ: w.cfg.repo.check_tz } : {});

type Input = NonNullable<NonNullable<RunCall["run"]["input"]>["merge_check"]>;
/** A full commit sha: only these reach git as the full suite's tip. */
const SHA = /^[0-9a-f]{40,64}$/;
/** A batch check's run key carries this (merge-queue unit): the run drops a conflicting branch and goes on instead of ending red. */
const BATCH_KEY = ":batch:";

/**
 * What the merge queue put in the run's input: the base, and the branches to merge onto it in order (this one last);
 * or the full suite's (`full_suite`): no branch, its tip a full sha or null.
 */
function inputOf(run: RunCall["run"]): Input {
  const i = run.input?.merge_check;
  const ok = i !== undefined && typeof i.base_ref === "string" && Array.isArray(i.branches) && i.branches.every((b) => typeof b === "string")
    && (i.full_suite ? i.branches.length === 0 && (i.full_suite.tip === null || SHA.test(String(i.full_suite.tip))) : i.branches.length > 0);
  if (!ok) {
    throw new RunFailure("invalid_input", "a merge-check run needs base_ref and branches, or a full suite with no branch and a commit sha or none");
  }
  return i;
}

/** A gate grant as the merge review lists it: the implement run it answered and the gate files it widened. */
type GateGrant = { run_id: string; paths: string[] };

/**
 * The item's gate grants (design 03-risk, 2026-12-05): its stored retries the controller applied as a gate grant
 * (`gate_grant` in the detail, src/controller/units/run-results/auto-grant.ts), oldest first. The full suite has none.
 */
async function gateGrants(w: Worker, c: RunCall): Promise<GateGrant[]> {
  if (c.run.input?.merge_check?.full_suite) return [];
  const out: GateGrant[] = [];
  for (const ch of await w.d.store.listStateChanges(c.item.id)) {
    if (ch.reason !== "retry_requested" || ch.detail?.gate_grant !== true) continue;
    let paths: unknown;
    try { paths = JSON.parse(String(ch.detail.added_paths ?? "[]")); } catch { paths = []; }
    out.push({ run_id: String(ch.detail.run_id ?? ""), paths: Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [] });
  }
  return out;
}

/** The merge-check result with the item's gate grants (`gate_grants`) when it has any, so the merge review lists each. */
async function withGateGrants(w: Worker, c: RunCall, result: Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const r = await result, gate_grants = await gateGrants(w, c);
  return gate_grants.length > 0 ? { ...r, gate_grants } : r;
}

async function mergeCheck(w: Worker, c: RunCall): Promise<Record<string, unknown>> {
  const { run, item, signal } = c;
  const { base_ref, branches, full_suite: full } = inputOf(run);
  // The full suite takes a general folder, so it never holds the queue's lane while the queue waits.
  const lane = full ? {} : { lane: MERGE_QUEUE_LANE };
  const handle = await w.route(item).sandbox.create({ repo: w.cfg.repo.path, branch: null, base_ref, ...lane }).catch((err: unknown) => {
    throw err instanceof BaseBehindOrigin ? new RunFailure("base_behind_origin", err.message, true) : new RunFailure("git_failed", `worktree: ${err instanceof Error ? err.message : "unknown"}`, true);
  });
  // How the folder's node_modules ends: a thrown run or a failed install drops it; a passed install keeps it.
  let end: FolderEnd = { failed: false };
  try {
    if (full?.tip) await w.git(handle, [...NO_HOOKS, "checkout", "--quiet", "--detach", full.tip]);
    const base_sha = (await w.git(handle, ["rev-parse", "HEAD"])).trim();
    // Each branch's head as merged here: the landing merges only these commits (one made meanwhile is checked again).
    const heads: Record<string, string> = {};
    // A batch (design 10-event-driven): a branch that conflicts is dropped and reported, the rest are checked once.
    const batch = run.idempotency_key.includes(BATCH_KEY);
    const dropped: { branch: string; conflicts: string[] }[] = [];
    const included: string[] = [];
    // Generated files (design 05-merge-conflict): rebuilt after the install step when a conflict in them took one side,
    // or when the base and a merged branch each changed sources.
    let rebuild = false;
    for (const branch of branches) {
      heads[branch] = (await w.git(handle, ["rev-parse", "--verify", "--end-of-options", `origin/${branch}^{commit}`])).trim();
      const bothChanged = await bothChangedSources(w, handle, `origin/${branch}`);
      const merge = await w.gitRaw(
        handle,
        [...NO_HOOKS, "merge", "--no-ff", "--no-edit", "-m", `Merge ${branch} (merge check)`, `origin/${branch}`],
        gitIdentity(w.cfg.agent_git_identity),
      );
      if (merge.exit_code === 0) {
        included.push(branch);
        rebuild ||= bothChanged;
        continue;
      }
      const conflicts = (await w.git(handle, ["diff", "--name-only", "-z", "--diff-filter=U"])).split("\0").filter(Boolean);
      if (conflicts.length === 0) throw new RunFailure("git_failed", `git merge: ${merge.stderr.trim()}`, true);
      if (onlyGenerated(w, conflicts) && (await takeGenerated(w, handle, conflicts)).rest.length === 0) {
        await w.gitWith(handle, [...NO_HOOKS, "commit", "--no-edit"], gitIdentity(w.cfg.agent_git_identity));
        included.push(branch);
        rebuild = true;
        continue;
      }
      if (!batch) return { result: "red", why: "conflict", branch, conflicts, base_sha };
      await w.gitRaw(handle, [...NO_HOOKS, "merge", "--abort"], gitIdentity(w.cfg.agent_git_identity));
      dropped.push({ branch, conflicts });
      delete heads[branch];
    }
    if (batch && included.length === 0) return { result: "red", why: "conflict", dropped, included, base_sha };
    const merged_sha = (await w.git(handle, ["rev-parse", "HEAD"])).trim();
    // The install command first, then the configured checks (checkList: its failing test files get one rerun), as the
    // local merge ran them, then the UI check where Chrome can start (not in the agent sandbox) when the merged result
    // changes its paths. The install command and the UI check are not rerun.
    const ui = w.cfg.repo.ui_check;
    const changed = ui && !full ? (await w.git(handle, ["diff", "--name-only", "-z", "--no-renames", base_sha, merged_sha])).split("\0").filter(Boolean) : [];
    const uiCheck = ui && (full ? full.ui : changed.some((f) => ui.paths.some((p) => f.startsWith(p)))) ? [ui.command] : null;
    const want = await projectNode(w, handle, merged_sha);
    const node: NodeChoice = want ? await chooseNode(w, handle, want) : { bin: null, version: "" };
    // Which Node ran the checks, in the worker log and the run's result: no version named is said, never silent.
    const nodeUsed = want ? `Node ${node.version} (${want.from})` : "the worker's Node: no version in .nvmrc or package.json engines";
    w.d.log.info(`merge check runs on ${nodeUsed}`, { run_id: run.id, node_bin: node.bin ?? "worker" });
    const jdk = await projectJdk(w, handle, merged_sha);
    // The same for the JDK: the result and the worker log carry one text, and a project naming no JDK is said, never silent.
    const jdkUsed = jdk ? `JDK ${await checkJdk(w, handle, jdk)} (${jdk.from})` : "no JDK was named in .java-version or the root Gradle toolchain";
    w.d.log.info(`merge check runs on ${jdkUsed}`, { run_id: run.id });
    const batchInfo = batch ? { dropped, included } : {};
    const red = async (failed: Failed, ui = false) => ({ result: "red", why: "checks", ...(await failure(w, failed, ui)), base_sha, merged_sha, node: nodeUsed, jdk: jdkUsed, ...batchInfo });
    const runOn = async (commands: readonly GateEntry[]) => {
      // The full test command runs under the run's host test slot (design 04-pre-push-gates), matched off its Node wrapper.
      const r = await w.runCheckList(run, handle, signal, { commands: commands.map((c) => viaNode(node, c)), env: checkEnv(w), slot: offNodeEntry });
      return { ...r, failed: r.failed && { ...r.failed, command: offNode(r.failed.command) } };
    };
    const kept = await installKept(w, handle, base_sha, merged_sha);
    if (kept) w.d.log.info("merge check: node_modules kept in the folder for this lock file; install skipped", { run_id: run.id, lock_hash: handle.kept_deps });
    const install = await w.checkTools.installStep(w.cfg.repo, runOn, (go) => (kept ? Promise.resolve(null) : cachedInstall(w, handle, go)));
    if (install?.failed) {
      end = { failed: true };
      return red(install.failed);
    }
    // install_commands run in their folders: only the install command's own node_modules is known to match.
    end = { failed: false, deps_installed: !w.cfg.repo.install_commands };
    const command = generatedCommand(w);
    if (rebuild && command) {
      const built = await runOn([[...command]]);
      if (built.failed) return red(built.failed);
    }
    // The test selection on the merged result: HEAD is merged_sha, so the diff is base_sha...merged_sha.
    const whole = w.checkTools.checkCommands(w.cfg.repo);
    const sel = full ? { commands: whole, selection: null } : await w.checkTools.selectedChecks(w.cfg.repo, whole, (args) => w.git(handle, args), base_sha, (line) => w.d.log.info(line, { run_id: run.id }));
    const test_selection = sel.selection ? { test_selection: { full: sel.selection.full, files: sel.selection.full ? [] : (sel.selection.files ?? []), reason: sel.selection.reason } } : {};
    const list = await checkList(w, sel.commands, runOn);
    if (list.failed) return { ...(await red(list.failed)), ...test_selection };
    const uiFailed = uiCheck ? (await runOn(uiCheck)).failed : null;
    if (uiFailed) {
      const onBase = full ? null : await baseUiCheck(w, c, base_ref, base_sha, uiCheck!, node);
      if (onBase) return { result: "red", why: "base_red", ...(await failure(w, onBase, true)), base_sha, node: nodeUsed, jdk: jdkUsed, ...batchInfo };
      return { ...(await red(uiFailed, true)), ...test_selection };
    }
    const flaky = list.flaky.length > 0 ? { flaky_tests: list.flaky } : {};
    return { result: "green", base_sha, merged_sha, heads, node: nodeUsed, jdk: jdkUsed, ...batchInfo, ...flaky, ...test_selection };
  } catch (err) {
    end = { failed: true };
    throw err;
  } finally {
    await w.d.sandbox.destroy(handle, end);
  }
}

/**
 * The UI check once more on the base alone (red main, design 03-risk): a fresh checkout of `base_ref`, pinned to the
 * checked `base_sha`, the install command, then the UI check, on the same Node as the change. Returns its failure, or
 * null when the base passes.
 */
async function baseUiCheck(w: Worker, { run, item, signal }: RunCall, base_ref: string, base_sha: string, uiCheck: readonly GateEntry[], node: NodeChoice): Promise<Failed | null> {
  const handle = await w.route(item).sandbox.create({ repo: w.cfg.repo.path, branch: null, base_ref }).catch((err: unknown) => {
    throw err instanceof BaseBehindOrigin ? new RunFailure("base_behind_origin", err.message, true) : new RunFailure("git_failed", `worktree: ${err instanceof Error ? err.message : "unknown"}`, true);
  });
  try {
    await w.git(handle, [...NO_HOOKS, "checkout", "--quiet", "--detach", base_sha]);
    const runOn = async (commands: readonly GateEntry[]) => (await w.runCheckList(run, handle, signal, { commands: commands.map((cmd) => viaNode(node, cmd)), env: checkEnv(w) })).failed;
    const failed = (await w.checkTools.installStep(w.cfg.repo, async (install) => ({ failed: await runOn(install) }), (go) => cachedInstall(w, handle, go)))?.failed ?? (await runOn(uiCheck));
    return failed && { ...failed, command: offNode(failed.command) };
  } finally {
    await w.d.sandbox.destroy(handle);
  }
}

/**
 * The check list (`repo.check_commands`, else the test command; the test command narrowed by the selection), with one rerun of a failing command on the vitest
 * test files its output names, else on the classes of the Gradle tests it names (`--tests <class>`, withTestFiles): a
 * passing rerun counts those tests as flaky (`file > name`, `class > method`) and the list goes on after that
 * command; a failing rerun, one that cannot start, or a failure naming no test returns the first failure.
 */
async function checkList(w: Worker, commands: readonly GateEntry[], runOn: (commands: readonly GateEntry[]) => Promise<CheckRound>): Promise<{ failed: Failed | null; flaky: string[] }> {
  const tools: MergeCheckTools = w.checkTools;
  let rest = [...commands];
  const flaky: string[] = [];
  while (rest.length > 0) {
    const r = await runOn(rest);
    if (!r.failed) break;
    const names = r.failed.failing_tests ?? failingTestNames(r.failed.tail);
    const files = tools.failingTestFiles(r.failed.tail);
    const targets = files.length > 0 ? files : gradleClasses(names);
    if (targets.length === 0) return { failed: r.failed, flaky };
    const again = await runOn([tools.withTestFiles(tools.ranEntry(r.failed), targets)]);
    if (again.failed) return { failed: r.failed, flaky };
    flaky.push(...names.filter((t) => !flaky.includes(t)));
    rest = rest.slice(r.results.length);
  }
  return { failed: null, flaky };
}

/**
 * The test classes of failing test names that name no vitest test file (`class > method`, Gradle), each once, in
 * order; a failed vitest suite (`file > (suite failed)...`) names no class.
 */
function gradleClasses(names: readonly string[]): string[] {
  return [...new Set(names.filter((n) => !/^\S+ > \(suite failed\)/.test(n)).map((n) => n.split(" > ")[0]!))];
}

/** A gate entry on the chosen Node (onNode), its folder kept. */
function viaNode(node: NodeChoice, e: GateEntry): GateEntry {
  return "argv" in e ? { dir: e.dir, argv: onNode(node, e.argv) } : onNode(node, e);
}

/** A gate entry as the project names it, without the Node wrapper `viaNode` adds. */
function offNodeEntry(e: GateEntry): GateEntry {
  return "argv" in e ? { dir: e.dir, argv: offNode(e.argv) } : offNode(e);
}

/**
 * What a failed check says: its command and exit text, the failing tests by name (`file > name`, a Gradle test as `class > method`, at most 10, as
 * the implement run names them) and its output tail (at most CHECK_TAIL_CHARS, 2000). A UI check's empty tail is
 * its reason (`how`: could not run, or its exit), so every UI-check failure keeps one. The tail goes through the
 * egress scan first; a flagged tail is withheld whole (null), and the names are kept.
 */
async function failure(w: Worker, failed: Failed, ui = false): Promise<Record<string, unknown>> {
  const tail = ui && failed.tail === "" ? failed.how : failed.tail;
  const clean = tail === "" || (await w.d.scanner.scan("run_outcome", tail)).clean;
  return {
    command: w.checkTools.commandText(w.checkTools.ranEntry(failed)),
    how: failed.how,
    failing_tests: failed.failing_tests ?? failingTestNames(failed.tail),
    output_tail: clean ? tail : null,
  };
}

export default defineRunKind({
  name: "merge-check",
  folder: false,
  timeouts: DEFAULT_TIMEOUTS,
  execute: (w, c) => withGateGrants(w, c, mergeCheck(w, c)),
});
