// Red main after merges (design 03-risk): the checks on the base tip, run by the batched full suite (full-suite.ts),
// the last green base they store, and the revert of a bad automatic merge. Kept out of local-merge.unit.ts, which may not grow (file budget); its I/O
// (the sandbox, the green bases table) is inline, as the unit's.

import { runChecks } from "../../../shared/run-checks.js"; import { checkCommands, missingToolchain } from "../../../shared/checks.js"; import { runKey } from "../../../shared/policy.js"; import { canReadChangedFiles, canRevertLocal } from "../../../shared/local-merge-sandbox.js"; import { LOCAL_SOURCE } from "../../../shared/local-commands.js";
import { touchesUi } from "../../../shared/screenshots.js";
import { failingTestNames, testSlotCap } from "../../../worker/index.js";
import { availableParallelism } from "node:os";
import { AUTO, SYSTEM } from "../support.js";
import type { Ctx } from "../context.js";
import { newestModeChange } from "../kernel.js";
import { GreenBaseStore } from "./green-base.js";
import type { LocalMergeUnit } from "./local-merge.unit.js";

type WorkItem = NonNullable<Awaited<ReturnType<LocalMergeUnit["item"]>>>;

/** What the red-main check's failing command printed: the failing tests by name (at most 10) and its tail (at most 2000 characters). */
export interface RedMainOutput {
  failing_tests: string[];
  output_tail: string;
}

/** Only an automatic merge this recent is reverted (design 03-risk): older ones take the stop. */
const REVERT_WINDOW_MS = 3_600_000;
/** A stored alert, as the reader lists it. */
type Alert = Awaited<ReturnType<Ctx["k"]["reader"]["listAlerts"]>>[number];
/** The loop reason of a reopen after a revert: the merge check's, so it counts and is shown as that loop is. */
const MERGE_CHECK_FAILED = "merge_check_failed";
/** The error code of the red_main alert for a check the host could not run (design 03-risk): the run failure class's word. */
const CHECKS_ENV = "checks_env";
/**
 * One environment alert per tip in this window, the alarms' 6 hours (core/alarms.ts, ALERT_DEDUPE_MS): re-exporting it
 * through core/local-merge.js makes an import cycle, and importing core/alarms.js here adds a legacy import.
 */
const ENV_ALERT_DEDUPE_MS = 6 * 3_600_000;
/** Alerts read to find the open red mains and the last stop, as the status views read them (src/ui/alarms.ts). */
const ALERTS_READ = 100;
/** The state change reason of a fix item closed as already done (run-results). */
const ALREADY_DONE = "already_done";
/** A full commit sha: only these reach git as arguments. */
const SHA = /^[0-9a-f]{40,64}$/;
/** One ancestry read in the checkout; it reads objects only. */
const ANCESTRY_TIMEOUT_MS = 60_000;

/** One round of checks on the base tip: the tip checked, and what failed (null: all passed). */
interface Round {
  tip: string | null;
  failed: string | null;
  /** The failing command and how it failed; null when the checks could not run at all. */
  command: string | null;
  how: string | null;
  output?: RedMainOutput;
  /**
   * Why the failure is the host's, not the merge's (design 03-risk): the output line that shows a missing toolchain
   * (`missingToolchain`), or the command's "could not run: …"; absent for a plain failure.
   */
  env?: { tool: string | null; line: string };
}

function greenBases(c: Ctx): GreenBaseStore | null {
  const db = c.k.db;
  return db ? new GreenBaseStore(db, () => new Date(c.k.nowMs()).toISOString()) : null;
}

/**
 * Whether the UI check runs on `tip` (design 03-risk), by the merge check's rule: the tip's own change (the diff from
 * its first parent, `localChangedFiles`) touches one of `repo.ui_check.paths`. Changed files that cannot be read (no
 * such read on the sandbox, a failed read) run it.
 */
async function runsUiCheck(c: Ctx, tip: string | null): Promise<boolean> {
  const { repo } = c.k.cfg;
  const ui = repo.ui_check;
  if (!ui) return false;
  const sandbox = c.k.d.sandbox;
  if (tip === null || !canReadChangedFiles(sandbox)) return true;
  const changed = await sandbox.localChangedFiles({ repo: repo.path, to: tip }).catch(() => null);
  return changed === null || touchesUi(changed, ui.paths);
}

/**
 * The install step (`repo.install_commands`, else `repo.install_command`), the checks and, when the tip's change
 * touches its paths (`runsUiCheck`), the UI check (`repo.ui_check`) on the base tip in a fresh detached checkout, each
 * entry in its folder (design 04-gate-commands), through the merge check's runner (`runChecks`: its tail, at most
 * CHECK_TAIL_CHARS). `where` names the tip in the text.
 */
async function checkTip(c: Ctx, where: string): Promise<Round> {
  const sandbox = c.k.d.sandbox!;
  const { repo } = c.k.cfg;
  let tip: string | null = null;
  try {
    const handle = await sandbox.create({ repo: repo.path, branch: null, base_ref: repo.base_branch });
    tip = handle.base_sha ?? null;
    try {
      const ui = repo.ui_check && (await runsUiCheck(c, tip)) ? [repo.ui_check.command] : [];
      const round = await runChecks({
        sandbox, handle, commands: [...(repo.install_commands ?? [repo.install_command]), ...checkCommands(repo), ...ui],
        env: { ...c.k.d.check_env }, timeout_ms: c.k.cfg.run_timeout_ms, signal: new AbortController().signal, redact: [],
      });
      if (!round.failed) return { tip, failed: null, command: null, how: null };
      // Named as shared/checks.ts commandText names a folder entry.
      const { dir } = round.failed;
      const command = `${round.failed.command.join(" ")}${dir === undefined ? "" : ` (in ${dir}/)`}`;
      const missing = missingToolchain(round.failed.tail);
      const env = round.failed.how.startsWith("could not run") ? { tool: null, line: round.failed.how } : (missing ?? undefined);
      return {
        tip, command, how: round.failed.how, failed: `\`${command}\` ${round.failed.how} on ${where} of \`${repo.base_branch}\``,
        output: { failing_tests: failingTestNames(round.failed.tail), output_tail: round.failed.tail }, ...(env ? { env } : {}),
      };
    } finally {
      await sandbox.destroy(handle);
    }
  } catch (err) {
    const why = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
    return { tip, failed: `the checks could not run on ${where} of \`${repo.base_branch}\`: ${why}`, command: null, how: null };
  }
}

/**
 * A check on the base tip that failed because of the host (design 03-risk): its tools are missing, or its command
 * could not run. Not the merge's fault and not a red main: nothing is reverted or reopened, no fix item is filed and
 * auto mode goes on; one `red_main` alert with error code `checks_env` on the tip names the missing tool or the
 * command. Safe to run twice: the alert's conditional insert stores it once.
 */
async function environment(c: Ctx, tip: string | null, r: Round): Promise<void> {
  const what = r.env!.tool === null ? `\`${r.command}\` ${r.how}` : `\`${r.command}\` could not start its tools: ${r.env!.tool} is missing (\`${r.env!.line}\`)`;
  const text = `${what} on the new tip of \`${c.k.cfg.repo.base_branch}\`. This is a problem with the host, not a red main: the merge is kept, nothing is reverted or reopened.`;
  c.k.d.log.warn("red main: the checks could not run on the host; merge kept", { base_sha: tip, command: r.command });
  if (tip === null) return;
  // G5: the alert reaches the status page, so its text is scanned as UI text first.
  const clean = (await c.k.reader.scan("ui", text)).clean;
  await c.k.commit({ writes: [{
    kind: "alert", dedupe_ms: ENV_ALERT_DEDUPE_MS,
    alert: { pattern: "red_main", pattern_key: `red_main:${tip}:${CHECKS_ENV}`, error_code: CHECKS_ENV, count: 1, detail: clean ? text : null },
  }] });
}

/**
 * Red main (design 03-risk): the batched full suite (full-suite.ts) runs the checks on the base tip. A pass stores that
 * tip as the project's green base. A check the host could not run (`environment`) is not red main. A failure of a
 * check reverts the merge when the batch is one automatic merge, `sole` (`revert`), and the checks run again on the
 * reverted tip: green raises the `red_main` alert with a note that the merge was reverted, files no fix item and
 * keeps auto mode; still red, or no revert, is red main (`redMain`: its alert, its fix item, auto mode set back to
 * manual), its text naming the batch's untested merges (`batch`). The revert is never undone. Returns the tip checked
 * first (null when none could be read). Safe to run twice: a repeat finds the merge reverted or the item reopened.
 */
export async function redMainCheck(c: Ctx, project: string, sole: WorkItem | null, batch: string): Promise<string | null> {
  if (!c.k.d.sandbox) return null;
  const lm = c.unit("local-merge");
  const first = await checkTip(c, "the tip");
  if (first.failed === null) {
    if (first.tip === null) return null;
    await greenBases(c)?.set(project, first.tip);
    await redMainPassed(c, first.tip, "the full suite on the base tip");
    return first.tip;
  }
  if (first.env) {
    await environment(c, first.tip ?? (await lm.baseTip()), first);
    return first.tip;
  }
  const merge = first.command !== null && sole ? await revertable(c, sole, first.tip) : null;
  const done = merge ? await revert(c, merge.item, merge.parent) : null;
  if (!merge || !done) {
    await lm.redMain(project, first.tip ?? (await lm.baseTip()), `${first.failed}; ${batch}`, first.output);
    return first.tip;
  }
  const again = await checkTip(c, "the reverted tip");
  if (again.failed === null && again.tip !== null) await greenBases(c)?.set(project, again.tip);
  await reopen(c, merge.item, done.sha, first);
  const reverted = `the factory reverted the merge of ${merge.item.id} (\`${merge.item.merge_sha}\`) as \`${done.sha}\``;
  if (again.failed === null) await lm.redMain(project, first.tip, `${first.failed}; ${reverted}, and the checks pass on it`, first.output, done.sha);
  else await lm.redMain(project, again.tip ?? done.sha, `${again.failed}; ${reverted} after \`${first.command}\` ${first.how} on the merge`, again.output);
  return first.tip;
}

/** The host's test slot cap (`test_slots`, else a quarter of its cores), as a worker's full test run reads it. */
export const hostSlotCap = (c: Ctx): number => testSlotCap(c.k.live.values().test_slots, availableParallelism());

/** Whether a red main is open (openRedMains): the full suite then runs after any merge, so a fix turns it green soon. */
export async function hasOpenRedMain(c: Ctx): Promise<boolean> {
  return (await openRedMains(c)).length > 0;
}

/**
 * Main is green again (design 03-risk): the check list passed in `check` on `tip`, so each open red_main alert on a
 * tip that `tip` descends from (`git merge-base --is-ancestor`, in a fresh checkout) resolves, all in one
 * `resolveRedMain`. A red tip that `tip` does not descend from stays open. Called after a red-main check and a merge
 * check that pass.
 */
export async function redMainPassed(c: Ctx, tip: string, check: string): Promise<void> {
  const open = await openRedMains(c);
  if (open.length === 0) return;
  const below = await ancestorsOf(c, open.map(redSha), tip);
  const fixed = open.filter((a) => below.has(redSha(a)));
  await resolveRedMain(c, fixed, open, `${checksText(c)} passed in ${check} on \`${tip.slice(0, 12)}\`, which descends from the red tip`);
}

/**
 * Red mains whose fix item closed as already done (design 03-risk): its implement run found the work on the base and
 * the check list passed there, so the open red_main alert resolves. The fix item is the one its `file_fix_item`
 * action filed. Every such alert of one poll resolves in one `resolveRedMain`, so auto mode comes back once. A poll
 * step: store reads only while a red_main alert is open.
 */
export async function redMainFixedStep(c: Ctx): Promise<void> {
  const open = await openRedMains(c);
  const fixed: Alert[] = [];
  const items: string[] = [];
  for (const a of open) {
    const fix = await fixItem(c, redSha(a));
    if (!fix || fix.stage !== "CLOSED" || fix.close_reason !== "completed" || fix.merge_sha !== null) continue;
    if (!(await c.k.reader.listStateChanges(fix.id)).some((s) => s.reason === ALREADY_DONE)) continue;
    fixed.push(a);
    items.push(fix.id);
  }
  await resolveRedMain(c, fixed, open, `${checksText(c)} passed on \`${c.k.cfg.repo.base_branch}\` when the fix item ${items.join(", ")} closed as already done`);
}

/** The base sha of a red_main alert, from its key `red_main:<sha>`. */
const redSha = (a: Alert): string => a.pattern_key.slice("red_main:".length).split(":")[0]!;

/** The check list as a note names it, each entry as shared/checks.ts commandText names it (`npm test`, `npm test (in web/)`). */
function checksText(c: Ctx): string {
  return checkCommands(c.k.cfg.repo).map((e) => `\`${"argv" in e ? `${e.argv.join(" ")} (in ${e.dir}/)` : e.join(" ")}\``).join(", ");
}

/**
 * The open red_main alerts of a red base (not a host check's), newest first, one per tip: not dismissed since raised,
 * however old. A red main stays red until a check passes, so the alarms' window does not close it here.
 */
async function openRedMains(c: Ctx): Promise<Alert[]> {
  const seen = new Set<string>();
  const out: Alert[] = [];
  for (const a of await c.k.reader.listAlerts({ limit: ALERTS_READ })) {
    if (a.pattern !== "red_main" || seen.has(a.pattern_key)) continue;
    seen.add(a.pattern_key);
    if (a.error_code === "red_main" && (a.dismissed_at === undefined || a.dismissed_at < a.created_at)) out.push(a);
  }
  return out;
}

/** The shas among `shas` that `tip` is or descends from; none without a sandbox, or for a read that fails to run. */
async function ancestorsOf(c: Ctx, shas: readonly string[], tip: string): Promise<Set<string>> {
  const out = new Set(shas.filter((s) => s === tip));
  const rest = shas.filter((s) => s !== tip && SHA.test(s));
  const sandbox = c.k.d.sandbox;
  if (rest.length === 0 || !sandbox || !SHA.test(tip)) return out;
  const { repo } = c.k.cfg;
  const handle = await sandbox.create({ repo: repo.path, branch: null, base_ref: repo.base_branch });
  try {
    for (const sha of rest) {
      // A read that cannot run is no answer: that red main stays open.
      const r = await sandbox.exec(handle, ["git", "merge-base", "--is-ancestor", sha, tip], { env: { ...c.k.d.check_env }, timeout_ms: ANCESTRY_TIMEOUT_MS }).catch(() => null);
      if (r?.exit_code === 0) out.add(sha);
    }
  } finally {
    await sandbox.destroy(handle);
  }
  return out;
}

/** The item the red main on `sha` filed to fix it (its delivered `file_fix_item` action); null before it is filed. */
async function fixItem(c: Ctx, sha: string): Promise<WorkItem | null> {
  const row = await c.k.actionByKey(`file_fix_item:red_main:${sha}`);
  return row?.delivered_ref ? c.k.reader.getWorkItemBySource(row.target.type, row.delivered_ref) : null;
}

/**
 * Resolves the `fixed` red_main alerts (of the `open` ones) as `system:auto`, with `note` (the passing check: its
 * commands and the tip) in the controller log and on each one's fix item. When no other red main stays open and the
 * stop in force is a red main's (the newest mode change is `system:auto` setting manual, the newest `auto_stopped`
 * alert raised by red main), auto mode is set back at that level and `auto_stopped` resolves too,
 * conditionally on that mode change still being the newest (`resolve_red_main`): a mode a person set since is left
 * as it is. Safe to run twice: a dismissal is conditional, the note keyed, and a repeat finds no open alert.
 */
async function resolveRedMain(c: Ctx, fixed: readonly Alert[], open: readonly Alert[], note: string): Promise<void> {
  if (fixed.length === 0) return;
  const restore = fixed.length === open.length ? await redMainStop(c) : null;
  await c.k.commit({ writes: [{ kind: "resolve_red_main", alert_ids: fixed.map((a) => a.id), actor: AUTO.id, note, restore }] });
  for (const a of fixed) {
    const fix = await fixItem(c, redSha(a));
    const body = `\`${c.k.cfg.repo.base_branch}\` is green again: ${note}. The red_main alarm on \`${redSha(a).slice(0, 12)}\` is resolved${restore ? ", and auto mode goes back on unless a person set the mode since" : ""}.`;
    if (fix) await c.unit("outbox").post(fix, fix.source, body, `<!-- factory:red-main-resolved:${redSha(a)} -->`);
  }
}

/** The auto-mode stop in force when a red main raised it (`resolveRedMain`); null otherwise. */
async function redMainStop(c: Ctx): Promise<{ level: string; mode_change: number; alert_id: string } | null> {
  const last = await newestModeChange(c.k.reader);
  if (!last || last.actor !== AUTO.id || last.new_value !== JSON.stringify("manual")) return null;
  const stop = (await c.k.reader.listAlerts({ limit: ALERTS_READ })).find((a) => a.pattern === "auto_stopped");
  if (!stop || stop.error_code !== "red_main") return null;
  return { level: last.project, mode_change: last.seq, alert_id: stop.id };
}

/**
 * The automatic merge the failing `tip` is, with the green base before it, when it may be reverted: a local item closed
 * by its merge at `tip`, merged by `system:auto` within REVERT_WINDOW_MS, onto the base stored green. Null otherwise: a
 * merge by a person, an older one, a tip that moved past it, or a base not stored green (already red, or no check has
 * passed since the table exists) is not blamed on the merge.
 */
async function revertable(c: Ctx, it: WorkItem, tip: string | null): Promise<{ item: WorkItem; parent: string } | null> {
  const store = greenBases(c);
  if (!store || tip === null || !canRevertLocal(c.k.d.sandbox)) return null;
  const cur = await c.unit("local-merge").item(it.id);
  if (!cur || cur.source.type !== LOCAL_SOURCE || cur.stage !== "CLOSED" || cur.close_reason !== "completed" || cur.merge_sha !== tip) return null;
  const merged = (await c.k.reader.listStateChanges(cur.id)).filter((s) => s.reason === "local_merged").at(-1);
  if (!merged || merged.actor.kind !== "system" || merged.actor.id !== AUTO.id) return null;
  if (c.k.nowMs() - Date.parse(merged.at) > REVERT_WINDOW_MS) return null;
  const parent = await store.get(cur.project);
  return parent === null ? null : { item: cur, parent };
}

/**
 * Reverts `item`'s merge on the local base (`revertLocal`), conditionally on the base at the merge and the merge's
 * first parent at `parent`; the item's branch gets the change back on top of the revert. The revert commit says `This
 * reverts commit <merge_sha>`, so the revert tracking records it on the item as any revert (`recordReverts`), before
 * the reopen clears its merge. Null when nothing was reverted (the merge's parent is not the green base, the base moved).
 */
async function revert(c: Ctx, item: WorkItem, parent: string): Promise<{ sha: string } | null> {
  const sandbox = c.k.d.sandbox;
  if (!canRevertLocal(sandbox) || item.merge_sha === null) return null;
  const { repo, agent_git_identity } = c.k.cfg;
  const r = await sandbox.revertLocal({
    repo: repo.path, base_ref: repo.base_branch, merge_sha: item.merge_sha, parent, branch: c.unit("local-merge").branchOf(item), identity: agent_git_identity,
  });
  if (!r.reverted) {
    c.k.d.log.info("red main: merge not reverted", { work_item_id: item.id, reason: r.refused });
    return null;
  }
  c.k.d.log.info("red main: merge reverted", { work_item_id: item.id, merge_sha: item.merge_sha, revert_sha: r.sha, branch_reapplied: r.branch_reapplied });
  await c.k.guard("revert verdict", () => c.unit("verdicts").recordReverts({ kind: "base_commit", sha: r.sha, message: `This reverts commit ${item.merge_sha}.` }));
  return { sha: r.sha };
}

/**
 * The reverted item goes back to implement as a loop, as a failed merge check sends it (`merge_check_failed`: stage
 * RUNNING, loop_count + 1, the implement run keyed by the new loop, the failing command, tests and tail in the
 * detail), or at `max_loops` waits in REVIEW on a person. Its close and merge are cleared. Conditional on the item
 * still closed by that merge, so a repeat or another replica adds no loop.
 */
async function reopen(c: Ctx, item: WorkItem, revert_sha: string, failed: Round): Promise<void> {
  const limit = c.k.cfg.max_loops;
  const merge_sha = item.merge_sha;
  // G5: the detail reaches the status page, so the tail is scanned as run outcome text first, as the merge check's is.
  const raw = failed.output?.output_tail ?? "";
  const tail = raw !== "" && (await c.k.reader.scan("run_outcome", raw)).clean ? raw : null;
  await c.unit("transitions").decide(item.id, (it) => {
    if (it.stage !== "CLOSED" || it.merge_sha === null || it.merge_sha !== merge_sha) return null;
    const loop = it.loop_count + 1;
    const detail = {
      reverted: true, merge_sha, revert_sha, command: failed.command, how: failed.how,
      failing_tests: JSON.stringify(failed.output?.failing_tests ?? []), output_tail: tail,
    };
    const open = { close_reason: null, merge_sha: null };
    if (loop >= limit) return { patch: { ...open, stage: "REVIEW", blocked_on: "human", blocked_reason: "max_loops" }, actor: SYSTEM, reason: "max_loops", detail };
    return {
      patch: { ...open, stage: "RUNNING", blocked_on: "none", blocked_reason: null, loop_count: loop },
      actor: SYSTEM, reason: MERGE_CHECK_FAILED, detail,
      enqueue: { kind: "implement", idempotency_key: runKey({ ...it, loop_count: loop }, "implement") },
    };
  });
}
