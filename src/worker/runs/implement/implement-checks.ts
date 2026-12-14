// The implement run's pre-push checks and gates (design §4): the check rounds and their fix step, the base rerun,
// the agent's gate hooks, and the scope, size and floor gates. Split out of implement.run.ts so parallel items
// that change different parts of the run do not share one file.
import { AGENT_STOP_CHECKS_DEFAULT, settingValues, type FloorHit, NumstatError, diffGates, scopeGate, BASE_CHECKOUT_DIR, CHECKS_FAILED_RUN, type CheckResult, type DoneCheckResult, TOOLCHAIN_MISSING, PrePushSelection, checkCommands, checkedLinesText, commandText, doneCheckRound, failingTestFiles, toolchainMissing, withTestFiles, IMPLEMENT_SCHEMA, type NeedsHuman, parseImplement, isCovered, sizeCaps, CHECKS_ENV, CHECKS_ENV_LIMIT, type Run, type WorkItem, type GateHooks, type PackRefusal, type SandboxHandle } from "./legacy-imports.js";
import { type FixContext, NO_HOOKS, RunFailure, failingTestNames, gitIdentity, renderWorkItem, scopeReply, tail } from "../../support.js";
import type { Worker } from "../../runner.js";
import { failingTestsOf, outputLines } from "./conflict-ask.js";
import type { GateEntry } from "../../../shared/checks.js";
import { MAX_FAILING_TESTS } from "../../../shared/output-summary.js";

/**
 * The pre-push checks of an implement run (design §4, decided 2026-11-03): `repo.check_commands` in order on
 * the committed branch, stopping at the first failure. The run's first failure may be a test that only timed out on a
 * busy host, so its failing test files run again alone, once (passesAlone); when they pass, the list goes on after that
 * command and `flaky` names those tests. Any other failure gets one fix step in the same run (the implement prompt
 * with the failing command and its output tail; the agent commits the fix), then the whole list runs again. A command
 * later in the list that fails for the first time then gets its own fix step (the type check hid the failing tests, so
 * no step could fix them). On a second failure of a command the failing test files run again on the base commit (failsOnBase):
 * when they all fail there too, the run fails with `checks_env`. When every failing test file outside allowed_paths
 * failed in this run and passes on the base, they are granted in the run (inRunGrant, design 04-pre-push-gates,
 * 2026-12-05): the item's allowed_paths widen in the store and one more fix step runs, then the list again. Otherwise
 * one comment names the command and the run fails with `checks_failed`, naming the failing tests and the fix step's
 * needs_human reason first, and asking once for every failing test file outside allowed_paths (outsideTests). Every
 * round runs in ratchet shrink mode (SHRINK_ENV). Returns the passing round's results, whether a fix step ran, and the
 * item with the allowed_paths the run now has; the caller commits the lowered lists, then runs the scope, size and floor
 * gates again on the final diff.
 */
export async function checksBeforePush(w: Worker, run: Run, item: WorkItem, handle: SandboxHandle, signal: AbortSignal, s: FixContext, sel: PrePushSelection): Promise<{ results: CheckResult[]; fixed: boolean; done: DoneCheckResult[] | undefined; item: WorkItem; flaky?: string[] }> {
  // Each round runs the test command on the test files its own diff reaches, plus the always-run list (design §4).
  // The item's done checks run in the same round, after the check list (doneCheckRound); their failure is a failed check.
  // The full test command, or one narrowed to more than 100 test files, runs under the run's host test slot (design
  // 04-pre-push-tests); a smaller narrowed one takes none.
  const done = doneCheckRound(w.cfg.repo, item.done_checks);
  // `passed`: the results so far of a round that goes on after a second try; only the commands after them run.
  const round = async (passed: readonly CheckResult[] = []) => {
    const commands = (await sel.commands(done.commands, (a) => w.git(handle, a), s.baseSha)).slice(passed.length);
    const ran = await w.runCheckList(run, handle, signal, { ...SHRINK_ENV, slot: true, commands });
    const r = done.mark({ ...ran, results: [...passed, ...ran.results] });
    // A failed test file check whose file the branch does not have says so, not its exit code (design 04-pre-push-gates).
    return done.testFile(r) ? done.missing(r, (await w.git(handle, ["ls-files", "-z", "--", "tests"])).split("\0").filter(Boolean)) : r;
  };
  await cleanTree(w, handle);
  let first = await round();
  let flaky: { flaky?: string[] } = {};
  if (first.failed && !toolchainMissing(first.failed.tail) && (await passesAlone(w, run, handle, signal, s.baseSha, first.failed))) {
    flaky = { flaky: [...failingTestsOf(first.failed)] };
    const { command, dir } = first.failed;
    first = await round([...first.results.slice(0, -1), { command, ...(dir === undefined ? {} : { dir }), ok: true, how: SECOND_TRY, tail: "" }]);
  }
  if (!first.failed) return { results: first.results, fixed: false, done: done.results(first), item, ...flaky };
  // A missing install is the host's, not the branch's: no fix step, and an infra failure (issue #229).
  const missing = toolchainMissing(first.failed.tail);
  if (missing) throw new RunFailure(TOOLCHAIN_MISSING, `\`${ranText(w, first.failed)}\` could not start its tools: ${missing}`.slice(0, 500), true, { output_tail: first.failed.tail });
  let ask = await fixStep(w, run, item, handle, signal, s, first.failed);
  // The last failure that had a fix step, and its place in the list: only a later command gets a step of its own, so the loop ends.
  let last = first.failed;
  let at = first.results.length;
  for (let granted = false; ; ) {
    await cleanTree(w, handle);
    const next = await round();
    if (!next.failed) return { results: next.results, fixed: true, done: done.results(next), item, ...flaky };
    const base = next.failed.missing ? null : await failsOnBase(w, run, handle, signal, s.baseSha, next.failed);
    if (base && base.files.every((f) => base.failing.has(f))) return checksEnv(w, run, item, next.failed, base.files);
    const outside = outsideTests(item, [last, next.failed], ask?.paths ?? []);
    const widened = granted || !base ? null : await inRunGrant(w, run, item, outside, ask?.paths ?? [], base);
    const later = next.results.length > at;
    if (!widened && !later) return checksFailed(w, run, item, last, next.failed, done.results(next), ask?.reason, outside);
    if (widened) {
      granted = true;
      item = widened;
    }
    last = next.failed;
    at = Math.max(at, next.results.length);
    ask = await fixStep(w, run, item, handle, signal, s, next.failed, widened ? outside : undefined);
  }
}

/** How a command whose failing test files passed on their second try reads, in its check result and the PR body. */
const SECOND_TRY = "passed on a second try";
/** The most failing test files that get a second try: more than these is a fault, not a slow host. */
const MAX_SECOND_TRY_FILES = 5;

/** The failing test files a failed check's whole output names, not only its tail; names that are no vitest file are left out. */
function failedFiles(failed: CheckResult): string[] {
  const named = failingTestsOf(failed).map((t) => t.split(" > ")[0]!).filter((f) => /\.test\.tsx?$/.test(f));
  return [...new Set([...named, ...failingTestFiles(failed.tail)])];
}

/** The entry that runs `files` alone: a test command the selection narrowed already names its own files, which are dropped. */
function onFiles(w: Worker, failed: CheckResult, files: readonly string[]): GateEntry {
  const test = w.cfg.repo.test_command;
  const narrowed = failed.dir === undefined && test.every((a, i) => failed.command[i] === a);
  return withTestFiles(narrowed ? test : w.checkTools.ranEntry(failed), files);
}

/**
 * The second try (design 04-pre-push-tests, 2026-12-12): whether the failing test files of the run's first failed check
 * pass when they run again alone, with the same env and time limit, no model call and no test slot. False with no rerun
 * when a pass could hide a fault: the command did not end by itself (a timeout leaves files that never ran), a failing
 * test or file is not named, more than MAX_SECOND_TRY_FILES failed, or the branch changed one of them.
 */
async function passesAlone(w: Worker, run: Run, handle: SandboxHandle, signal: AbortSignal, baseSha: string, failed: CheckResult): Promise<boolean> {
  const files = failedFiles(failed);
  if (failed.missing || !/^exited \d+$/.test(failed.how) || files.length === 0 || files.length > MAX_SECOND_TRY_FILES) return false;
  const names = failingTestsOf(failed);
  if (!names.every((t) => files.includes(t.split(" > ")[0]!))) return false;
  // The list of names is capped: vitest's own count says whether it holds every failed file.
  const count = /^\s*Test Files\s+(\d+) failed/m.exec(failed.tail)?.[1];
  if (count === undefined ? names.length >= MAX_FAILING_TESTS : Number(count) !== files.length) return false;
  const changed = new Set((await w.git(handle, ["diff", "--name-only", "-z", "--no-renames", baseSha, "HEAD"])).split("\0"));
  // A folder entry's output names its files from that folder; git names them from the run folder.
  if (files.some((f) => changed.has(failed.dir === undefined ? f : `${failed.dir}/${f}`))) return false;
  const passed = !(await w.runCheckList(run, handle, signal, { ...SHRINK_ENV, commands: [onFiles(w, failed, files)] })).failed;
  w.d.log.info(passed ? "failing test files passed on a second try" : "failing test files failed again on a second try", { run_id: run.id, files: files.join(" ") });
  return passed;
}

/**
 * The check gate of an already-done answer (design 04-pre-push-gates, decided 2026-11-28): the branch has no commits, so
 * the check list and the item's done checks run once on the base, with no fix step (there is no change to fix). A
 * failure fails the run with `checks_failed` and the item does not close. Returns each done-when line's result.
 */
export async function alreadyDoneChecks(w: Worker, run: Run, item: WorkItem, handle: SandboxHandle, signal: AbortSignal, baseSha: string, sel: PrePushSelection): Promise<DoneCheckResult[] | undefined> {
  const done = doneCheckRound(w.cfg.repo, item.done_checks);
  await cleanTree(w, handle);
  let r = done.mark(await w.runCheckList(run, handle, signal, { slot: true, commands: await sel.commands(done.commands, (a) => w.git(handle, a), baseSha) }));
  if (done.testFile(r)) r = done.missing(r, (await w.git(handle, ["ls-files", "-z", "--", "tests"])).split("\0").filter(Boolean));
  if (!r.failed) return done.results(r);
  const missing = toolchainMissing(r.failed.tail);
  if (missing) throw new RunFailure(TOOLCHAIN_MISSING, `\`${ranText(w, r.failed)}\` could not start its tools: ${missing}`.slice(0, 500), true, { output_tail: r.failed.tail });
  const results = done.results(r);
  throw new RunFailure(CHECKS_FAILED_RUN, `the implementer answered already_done, but ${failedText(w, r.failed)}${checkedLinesText(r.failed)}`.slice(0, 500), false, {
    output_tail: r.failed.tail, ...(results ? { done_checks: results } : {}),
  } as RunFailure["extra"]);
}

/** The base rerun's result: a file missing on the base fails the round without being named, so only `passed` reads as passing. */
type BaseRerun = { files: string[]; passed: boolean; failing: ReadonlySet<string> };

/**
 * The base rerun (design §4, decided 2026-11-07): the test files `failed` names run again with the same
 * command and env, on a temporary detached worktree of `baseSha` inside the run folder (BASE_CHECKOUT_DIR),
 * removed afterwards. Returns the files it ran, whether the base round passed, and the files the base output names as
 * failing; null when the output names no test file (no base run) or when the base run cannot start (logged): those stay
 * `checks_failed`.
 */
async function failsOnBase(w: Worker, run: Run, handle: SandboxHandle, signal: AbortSignal, baseSha: string, failed: CheckResult): Promise<BaseRerun | null> {
  const files = failingTestFiles(failed.tail);
  if (files.length === 0) return null;
  const cannotStart = (why: string) => {
    w.d.log.warn("base rerun could not start; the run fails with checks_failed", { run_id: run.id, error: why.slice(0, 300) });
    return null;
  };
  try {
    await removeBaseCheckout(w, handle);
    await w.git(handle, [...NO_HOOKS, "worktree", "add", "--quiet", "--detach", BASE_CHECKOUT_DIR, baseSha]);
  } catch (err) {
    await removeBaseCheckout(w, handle);
    return cannotStart(err instanceof Error ? err.message : "unknown");
  }
  try {
    const round = await w.runCheckList(run, handle, signal, { slot: true, commands: [withTestFiles(w.checkTools.ranEntry(failed), files)], cwd: BASE_CHECKOUT_DIR });
    if (!round.failed) return { files, passed: true, failing: new Set() };
    const missing = round.failed.how.startsWith("could not run") ? round.failed.how : toolchainMissing(round.failed.tail);
    if (missing) return cannotStart(missing);
    return { files, passed: false, failing: new Set(failingTestFiles(round.failed.tail)) };
  } finally {
    await removeBaseCheckout(w, handle);
  }
}

/** Removes the base rerun's worktree, if there is one; best effort, a failure leaves it for the next add to refuse. */
async function removeBaseCheckout(w: Worker, handle: SandboxHandle): Promise<void> {
  await w.gitRaw(handle, [...NO_HOOKS, "worktree", "remove", "--force", BASE_CHECKOUT_DIR]);
  await w.gitRaw(handle, ["worktree", "prune"]);
}

/**
 * The fix step: one agent call with the implement prompt, write tools and the run's own git folder writable (as the merge step), for a failed
 * check or a before_finish pack check's refusal. The output tail goes through the egress scan first; a finding drops it from the prompt.
 * After an in-run grant (`granted`), the prompt names the granted test files. Returns the agent's needs_human answer,
 * when it gave one: the check failure names its reason and asks for the paths it names.
 */
export async function fixStep(
  w: Worker,
  run: Run,
  item: WorkItem,
  handle: SandboxHandle,
  signal: AbortSignal,
  s: FixContext,
  failed: CheckResult | PackRefusal,
  granted: readonly string[] = [],
): Promise<NeedsHuman | undefined> {
  const output = await outputLines(w, "check" in failed ? failed.reason : failed.tail);
  // The failing tests and their first assertion message come before the tail: the failing step can sit before it.
  const named = "check" in failed ? [] : failingTestsOf(failed);
  const testLines = named.length > 0 && (await w.d.scanner.scan("log", named.join("\n"))).clean
    ? ["Failing tests:", ...named.map((t) => `- \`${t.replace(/`/g, "'")}\``), ""] : [];
  const cmd = "check" in failed ? failed.check : ranText(w, failed);
  const files = "check" in failed ? [] : failedFiles(failed);
  const confirm = !("check" in failed) && files.length > 0
    ? `run only the failed test files yourself to confirm, \`${commandText(onFiles(w, failed, files))}\`, never the whole test command`
    : cmd === commandText(w.cfg.repo.test_command)
    ? "run the test files related to your change yourself to confirm, as file arguments, never the whole test command"
    : `run \`${cmd}\` yourself to confirm`;
  const result = await w.agent(run, item, handle, signal, {
    prompt: [
      renderWorkItem(item, { includeSpec: true }),
      "check" in failed ? "## A pack check refused before push" : "## Checks failed before push",
      "",
      "check" in failed
        ? `Before its gates, the factory ran the pack check \`${cmd}\` on this branch and it refused. Your work is already committed. Find the cause, fix it and commit the fix. Do not rebase, reset, amend or push: the factory runs the pack checks again (refusals past the check's retries fail the run), then its checks and the scope, size and floor gates, and pushes only if all pass. Change only files under the allowed paths.`
        : `Before pushing, the factory ran its checks on this branch and \`${cmd}\` failed (${failed.how})${checkedLinesText(failed)}. Your work is already committed. Its output below is what to fix: find the cause, fix it, ${confirm}, and commit the fix. Do not rebase, reset, amend or push: the factory runs every check again, then the scope, size and floor gates, and pushes only if all pass.${granted.length > 0 ? "" : " This is the only fix step in this run."} Change only files under the allowed paths.`,
      ...("missing" in failed && failed.missing ? ["", missingNote(failed.missing)] : []),
      ...("check" in failed ? [] : outsideNote(outsideTests(item, [failed], []))),
      ...grantedNote(granted),
      "",
      ...testLines,
      ...output,
    ].join("\n"),
    model_class: s.model,
    output_schema: IMPLEMENT_SCHEMA,
    writable_paths: [s.gitDir],
    env_allowlist: gitIdentity(w.cfg.agent_git_identity),
    gate_hooks: await gateHooks(w, run, item, s.start, s.baseSha),
  }, "check" in failed ? `pack-${failed.check}` : "fix");
  const out = parseImplement(result.output);
  if (!out.ok) throw new RunFailure("invalid_output", out.error, false, { output_tail: tail(result.transcript) });
  await w.distrustAgentGit(handle, s.dirs);
  return out.value.needs_human;
}

/** The fix step's note on a test file check whose file does not exist: the closest existing test file by name, when there is one. */
function missingNote(m: NonNullable<CheckResult["missing"]>): string {
  const closest = m.closest ? ` The closest existing test file by name is \`${m.closest}\`: if it holds the tests this check means, say so in your answer.` : "";
  return `The test file \`${m.file}\` does not exist on this branch, so the check found no tests to run.${closest} Otherwise create \`${m.file}\` with the tests for its done-when line.`;
}

/**
 * The fix step's note on the failing test files outside allowed_paths (design 04-pre-push-gates, 2026-11-30): ask
 * once for all of them, never one per answer. None when every failing test file is allowed.
 */
function outsideNote(outside: readonly string[]): string[] {
  if (outside.length === 0) return [];
  return [
    "",
    `These failing test files are outside the allowed paths: ${outside.map((f) => `\`${f}\``).join(", ")}. If the fix needs any of them, find every failing file outside the allowed paths in the output below and in the test files related to your change, then answer needs_human once with all of them in \`paths\`.`,
  ];
}

/**
 * The fix step's note after an in-run grant (design 04-pre-push-gates, 2026-12-05): the failing test files the factory
 * added to the allowed paths, to update so they follow the change. None before a grant.
 */
function grantedNote(granted: readonly string[]): string[] {
  if (granted.length === 0) return [];
  return [
    "",
    `The factory added these failing test files to the allowed paths because they fail on this branch and pass on the base: ${granted.map((f) => `\`${f}\``).join(", ")}. Update them so they follow the change; this is one more fix step in this run.`,
  ];
}

/**
 * The failing test files of `rounds` outside allowed_paths, the ones `asked` names first (in its order), then the rest in
 * output order: the run's one question names them all (design 04-pre-push-gates, 2026-11-30).
 */
function outsideTests(item: WorkItem, rounds: readonly CheckResult[], asked: readonly string[]): string[] {
  const failed = [...new Set(rounds.flatMap((r) => failingTestFiles(r.tail)))].filter((f) => !isCovered(f, item.allowed_paths));
  return [...new Set([...asked.map((p) => p.trim()).filter((p) => failed.includes(p)), ...failed])];
}

/**
 * The controller's grant key, per-item budget, in-run grant reason and gate grant key (controller/units/run-results/auto-grant.ts:
 * AUTO_GRANT, MAX_AUTO_GRANTS, MAX_ORDINARY_FILES, IN_RUN_GRANT, GATE_GRANT), the same values: an import would cross components.
 * tests/implement-checks-in-run-grant.test.ts reads the stored grant with the controller's.
 */
const AUTO_GRANT = "auto_grant";
const MAX_AUTO_GRANTS = 3;
const MAX_ORDINARY_FILES = 6;
const IN_RUN_GRANT = "paths_auto_granted";
const GATE_GRANT = "gate_grant";
/** The actor of an in-run grant, the auto-grant job's (controller/background-jobs.ts). */
const GRANT_ACTOR = { kind: "system", id: "system:auto-grant" } as const;

/**
 * The in-run grant (design 04-pre-push-gates, 2026-12-05): when auto_grant_test_paths is on for the project, every
 * failing test file outside allowed_paths (`outside`) ran on the base and the base round passed (`base`; a file missing there fails it), they are all test
 * paths (test_globs, off the gate list), the fix step asked for nothing else (a source file still asks the owner) and
 * the item's earlier automatic grants leave room (MAX_AUTO_GRANTS grants, shared with the controller's needs-human
 * grant; its gate grants are counted apart; test files add nothing to its MAX_ORDINARY_FILES total), the item's
 * allowed_paths widen in the store: one `paths_auto_granted` state change with `auto_grant`, the run id and the added
 * paths, and one comment naming each file. Returns the item as stored after it; null: no grant, the run asks as before.
 */
async function inRunGrant(w: Worker, run: Run, item: WorkItem, outside: readonly string[], asked: readonly string[], base: BaseRerun): Promise<WorkItem | null> {
  if (outside.length === 0 || !base.passed || !outside.every((f) => base.files.includes(f))) return null;
  if (asked.some((p) => !isCovered(p.trim(), item.allowed_paths) && !outside.includes(p.trim()))) return null;
  const r = w.live.resolved();
  if ((r.projects[item.project]?.auto_grant_test_paths ?? r.global.auto_grant_test_paths).value !== true || !w.live.testPathsOnly(outside)) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await w.d.store.getWorkItem(item.id);
    if (!current) return null;
    const grants = (await w.d.store.listStateChanges(item.id)).filter((c) => c.detail?.[AUTO_GRANT] === true && c.detail?.[GATE_GRANT] !== true && ["retry_requested", IN_RUN_GRANT].includes(c.reason));
    if (grants.some((g) => g.reason === IN_RUN_GRANT && g.detail?.run_id === run.id)) return current; // stored already: a rerun of this step
    const added = outside.filter((f) => !isCovered(f, current.allowed_paths));
    if (grants.length >= MAX_AUTO_GRANTS) return null; // test files only: none counts toward the ordinary-file total
    const note = `${added.join(", ")} granted automatically in the run because they fail on this branch and pass on the base (auto_grant_test_paths)`;
    const t = await w.d.store.transition({
      id: item.id, expected_version: current.version, patch: { allowed_paths: [...current.allowed_paths, ...added] }, actor: GRANT_ACTOR, reason: IN_RUN_GRANT,
      detail: { [AUTO_GRANT]: true, run_id: run.id, added_paths: JSON.stringify(added), note },
    });
    if (!t.ok) {
      if (t.reason === "version_conflict") continue;
      return null;
    }
    await w.comment(t.item, { pr: null, body: grantComment(added), marker: `<!-- factory:auto-grant:${run.id} -->` });
    w.d.log.info("failing test files granted automatically in the run", { run_id: run.id, work_item_id: item.id, paths: added.join(" ") });
    return t.item;
  }
  return null;
}

/** The in-run grant's comment: each granted file, and the item's grant budget. */
function grantComment(added: readonly string[]): string {
  return [
    "## Factory: failing tests granted automatically",
    "",
    "The implement run's checks failed in test files outside the allowed paths. Each fails on this branch and passes on the base, so the factory added them to the allowed paths and the run goes on fixing them:",
    "",
    ...added.map((f) => `- \`${f.replace(/`/g, "'")}\``),
    "",
    `Granted automatically (\`auto_grant_test_paths\`); the review checks that the edits there only follow the change. Up to ${MAX_AUTO_GRANTS} automatic grants happen per item, at most ${MAX_ORDINARY_FILES} of their files ordinary (test files do not count): a later ask waits for you.`,
  ].join("\n");
}

/** A check result's command as it is shown: its argv, then `(in <dir>/)` for a folder entry (design 04-gate-commands). */
const ranText = (w: Worker, r: CheckResult) => commandText(w.checkTools.ranEntry(r));

/** The longest stored failure detail (design 04-pre-push-gates). */
const DETAIL_MAX = 500;

/**
 * The checks_failed detail (design 04-pre-push-gates, 2026-11-30): `head` (the failing tests, the fix step's reason,
 * the second failure), then `; outside allowed_paths: <files>` (every one, the run's one question), then `prior` (the
 * first failure). `prior` goes first when they do not fit, then the file list gives way to its count, which the
 * comment lists in full; the 500-character cut stays.
 */
function checksFailedDetail(head: string, prior: string, outside: readonly string[]): string {
  if (outside.length === 0) return `${head}${prior}`.slice(0, DETAIL_MAX);
  const asks = `; outside allowed_paths: ${outside.join(", ")}`;
  if (head.length + asks.length + prior.length <= DETAIL_MAX) return `${head}${asks}${prior}`;
  if (head.length + asks.length <= DETAIL_MAX) return `${head}${asks}`;
  return `${head}; ${outside.length} failing test files outside allowed_paths, listed in the comment`.slice(0, DETAIL_MAX);
}

/**
 * The push-blocked comment's one question for the failing test files outside allowed_paths (design 04-pre-push-gates,
 * 2026-11-30): every file, then one reply allowing them all. None when every failing test file is allowed.
 */
function outsideAsk(outside: readonly string[]): string[] {
  if (outside.length === 0) return [];
  return [
    "Failing test files outside allowed_paths (while the run still retries, `/paths` with each file as `+<path>` allows them for its next attempt):",
    "",
    ...outside.map((f) => `- \`${f.replace(/`/g, "'")}\``),
    "",
    ...scopeReply(outside),
    "",
  ];
}

/** The longest command a checks_failed detail shows (design 04-pre-push-gates): a longer one is cut, so the failing tests before it stay. */
const DETAIL_COMMAND_MAX = 120;

/** `text` cut to at most `max` characters, ending in `…` when cut. */
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A failed check as the outcome says it: a missing test file's text with its command, else the command (cut to `max`) and how it failed. */
const failedText = (w: Worker, r: CheckResult, max = Number.POSITIVE_INFINITY) => {
  const cmd = cut(ranText(w, r), max);
  return r.missing ? `${r.how} (\`${cmd}\`)` : `\`${cmd}\` ${r.how}`;
};

/** The architecture ratchet lists, and the env under which the pre-push checks lower (never raise) them (design §4). */
export const RATCHET_LISTS = "tests/architecture/known-violations/";
const SHRINK_ENV = { env: { SF_RATCHET_SHRINK: "1" } };

/**
 * `checks_failed` (a task failure): one comment keyed on the run, naming the failing tests and the fix step's reason
 * right after its heading, then the failing test files outside allowed_paths with one reply allowing them all, then the
 * full command; nothing is pushed. The stored detail starts the same way, with the command cut to DETAIL_COMMAND_MAX,
 * so the names survive the detail's 500-character cut, and ends with the outside files (design 04-pre-push-gates).
 */
async function checksFailed(w: Worker, run: Run, item: WorkItem, first: CheckResult, second: CheckResult, done: DoneCheckResult[] | undefined, reason: string | undefined, outside: readonly string[]): Promise<never> {
  const cmd = ranText(w, second);
  const before = ranText(w, first);
  // The failing tests by name (design §5 Restarts), so the detail says what broke, not only the exit code.
  const tests = failingTestsOf(second);
  const said = reason?.trim().replace(/\s+/g, " ") ?? "";
  const body = [
    "## Factory pre-push checks: push blocked",
    "",
    ...(tests.length > 0 ? ["Failing tests:", "", ...tests.map((t) => `- \`${t.replace(/`/g, "'")}\``), ""] : []),
    ...(said ? [`The fix step said: ${said}`, ""] : []),
    ...outsideAsk(outside),
    `Before pushing, the implement run ran the checks (\`repo.check_commands\`). \`${before}\` failed (${first.how}); after one fix step, \`${cmd}\` failed (${second.how})${checkedLinesText(second)}.`,
    "",
    "Nothing was pushed to the change's branch. The run failed with `checks_failed`; the factory retries it from the kept commits until `max_attempts`.",
  ].join("\n");
  await w.comment(item, { pr: null, body, marker: `<!-- factory:checks:${run.id} -->` });
  const lead = [...(tests.length > 0 ? [`failing tests: ${tests.join(", ")}`] : []), ...(said ? [`the fix step said: ${said}`] : [])];
  const head = [...lead, `${failedText(w, second, DETAIL_COMMAND_MAX)} after one fix step${checkedLinesText(second)}`].join("; ");
  const prior = ` (before it: ${failedText(w, first, DETAIL_COMMAND_MAX)})`;
  throw new RunFailure(CHECKS_FAILED_RUN, checksFailedDetail(head, prior, outside), false, {
    output_tail: second.tail, ...(done ? { done_checks: done } : {}), // each done-when line's result, on the failed outcome
  } as RunFailure["extra"]);
}

/**
 * `checks_env` (design §5 Restarts): one comment, keyed on the run, names the test files that fail on the base
 * too; a failed post is logged. Nothing is pushed. The controller requeues the run without spending an attempt
 * or a restart, at most CHECKS_ENV_LIMIT times per item.
 */
async function checksEnv(w: Worker, run: Run, item: WorkItem, failed: CheckResult, files: string[]): Promise<never> {
  const cmd = ranText(w, failed);
  const body = [
    "## Factory pre-push checks: failing on the base branch too",
    "",
    `Before pushing, the implement run ran the checks (\`repo.check_commands\`), and \`${cmd}\` failed (${failed.how}), also after one fix step. The failing test files fail the same way on a clean checkout of the base commit, so the factory reads them as flaky or broken on the base, not as a fault of this branch:`,
    "",
    ...files.map((f) => `- \`${f.replace(/`/g, "'")}\``),
    "",
    `Nothing was pushed to the change's branch. The run failed with \`${CHECKS_ENV}\`; the factory retries it from the kept commits without spending an attempt, at most ${CHECKS_ENV_LIMIT} times per item, then waits for a person.`,
  ].join("\n");
  await w.comment(item, { pr: null, body, marker: `<!-- factory:checks:${run.id} -->` });
  throw new RunFailure(CHECKS_ENV, `\`${cmd}\` ${failed.how} after one fix step, and on the base commit too; failing tests: ${files.join(", ")}`.slice(0, 500), false, {
    output_tail: failed.tail,
  });
}

/** The item's size caps: its one-time cap, else its project's settings (src/core/size-cap.ts). The worker's copy of `itemSizeCaps`: it reaches core/ only through legacy-imports.ts. */
export const itemCaps = async (w: Worker, item: WorkItem) => sizeCaps(await w.d.store.listStateChanges(item.id), settingValues(item.project, w.cfg.settings, w.d.learned));

/**
 * The gate hooks for an implement agent step (design §4, issue #302): the values the worker's gates use, the check list
 * with the check env (no test database), the Stop hook's cap with what earlier steps used, and the test selection.
 */
export async function gateHooks(w: Worker, run: Run, item: WorkItem, start: string, baseSha: string): Promise<GateHooks> {
  return {
    allowed_paths: [...item.allowed_paths], start_sha: start, base_sha: baseSha,
    limits: await itemCaps(w, item),
    check_commands: checkCommands(w.cfg.repo),
    check_env: { ...w.d.toolEnv, ...w.slotEnv() },
    stop_checks: w.cfg.agent_stop_checks ?? AGENT_STOP_CHECKS_DEFAULT,
    stop_blocks_used: w.scratch.get(run)?.stop_blocks ?? 0,
    ...(w.cfg.repo.test_selection ? { selection: { test_command: [...w.cfg.repo.test_command], test_selection: w.cfg.repo.test_selection } } : {}),
  };
}

/**
 * Makes the working tree the committed branch before the checks: changes left uncommitted or untracked files
 * would be checked but not pushed. Ignored files (installed dependencies) stay. Hooks off.
 */
async function cleanTree(w: Worker, handle: SandboxHandle): Promise<void> {
  const status = await w.git(handle, ["status", "--porcelain", "-z", "--untracked-files=normal"]);
  if (status.replace(/\0/g, "").trim() === "") return;
  await w.git(handle, [...NO_HOOKS, "reset", "--quiet", "--hard", "HEAD"]);
  await w.git(handle, [...NO_HOOKS, "clean", "-fdq"]);
}

/** `git diff --quiet ...`: true when it reports a difference (exit 1), throws on any other failure. */
export async function differs(w: Worker, handle: SandboxHandle, args: string[]): Promise<boolean> {
  const r = await w.gitRaw(handle, args);
  if (r.exit_code === 0) return false;
  if (r.exit_code === 1) return true;
  throw new RunFailure("git_failed", `git ${args.join(" ")}: ${r.stderr.trim()}`, true);
}

export async function unmerged(w: Worker, handle: SandboxHandle): Promise<string[]> {
  return (await w.git(handle, ["diff", "--name-only", "-z", "--diff-filter=U"])).split("\0").filter(Boolean);
}

/**
 * The pre-push step (design §4): runs before any handoff row and before every push, on the cumulative
 * branch diff against the merged-in base SHA from syncBase (three-dot, so files only base changed are left out). In order:
 * scope gate (fails `scope_violation`), size gate (fails `diff_too_large`), floor check (returns the floor
 * paths above the item's tier, for the controller to block on; null means the branch may be pushed). Gates, not dials: no config turns them off.
 */
export async function prePushGates(
  w: Worker,
  run: Run,
  item: WorkItem,
  handle: SandboxHandle,
  baseSha: string,
  conflicts: readonly string[] = [],
): Promise<{ floor: FloorHit[] | null; paths: string[] }> {
  await scopeGateStep(w, run, item, handle, baseSha, conflicts);
  // The item's project's gate settings (design 2026-11-01), read only through settingValues, with its size caps. The
  // gates themselves are src/shared/pre-push.ts, shared with `session finish` (design §5, 2026-11-01).
  const s = settingValues(item.project, w.cfg.settings, w.d.learned);
  let gates;
  try {
    gates = await diffGates((args) => w.git(handle, args), baseSha, item, { ...s, ...(await itemCaps(w, item)) });
  } catch (err) {
    if (err instanceof NumstatError) throw new RunFailure("git_failed", err.message, true);
    throw err;
  }
  if (gates.size !== null) throw new RunFailure("diff_too_large", gates.size);
  return { floor: gates.floor, paths: gates.paths };
}

/**
 * Scope gate: the files the branch changes against allowed_paths, with the same coverage rule as triage.
 * A file the base merge conflicted in (both sides changed it) passes (decision changed 2026-11-02).
 */
async function scopeGateStep(
  w: Worker,
  run: Run,
  item: WorkItem,
  handle: SandboxHandle,
  baseSha: string,
  conflicts: readonly string[],
) {
  const outside = await scopeGate((args) => w.git(handle, args), baseSha, item.allowed_paths, conflicts);
  if (outside.length === 0) return;
  const body = [
    "## Factory scope check: push blocked",
    "",
    "The implementer changed files outside the approved allowed paths, so the branch was not pushed:",
    "",
    ...outside.map((p) => `- \`${p}\``),
    "",
    ...scopeReply(outside),
  ].join("\n");
  await w.comment(item, { pr: null, body, marker: `<!-- factory:scope:${run.id} -->` });
  throw new RunFailure("scope_violation", `files outside allowed_paths: ${outside.join(", ")}`.slice(0, 500));
}
