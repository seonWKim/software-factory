// The batched full suite on main (design 03-main-checks, owner decision 2026-12-05): the merge check runs only the tests a
// change reaches (design 04-pre-push-gates, test tiers), so the full check list runs on the local base tip after
// merges, in batches: once `repo.full_suite_every_merges` merges are untested, or once the oldest untested merge is
// `repo.full_suite_max_wait_minutes` old, whichever comes first, and at once after a merge while a red main is open.
// The controller only decides: the poll step queues a merge-check run with `full_suite` (a worker runs the suite under
// its host test slot), and the run's result is applied on a later poll (`fullSuiteChecked`, through run-results). The
// untested merges and the run in flight live in one store cursor, each change a conditional write, so another
// replica or a repeat queues and applies nothing twice; nothing is kept in process. Its I/O (the store's cursor and
// run calls, the sandbox's changed-files read) is inline, as red-main.ts's.

import { canReadChangedFiles } from "../../../shared/local-merge-sandbox.js";
import { touchesUi } from "../../../shared/screenshots.js";
import type { Run, RunId, WorkItemId } from "../../../shared/types.js";
import { SYSTEM } from "../support.js";
import type { Ctx } from "../context.js";
import { type Reverted, firstRound, hasOpenRedMain, revertedRound, roundOf } from "./red-main.js";

/** The store cursor holding the batch (one local base per controller). */
export const FULL_SUITE_CURSOR = "full_suite";
/** Defaults of `repo.full_suite_every_merges` and `repo.full_suite_max_wait_minutes` (fullSuiteConfig in load-config.ts). */
const EVERY_MERGES = 10;
const MAX_WAIT_MINUTES = 60;
/** Conditional writes tried before a lost race gives up until the next merge or poll. */
const TRIES = 3;
/** The run kind the full suite runs as: the merge check's, with `full_suite` in its input (design 03-risk). */
const MERGE_CHECK = "merge-check";

/** A merge not yet covered by a full suite run: its merge commit, its item and when it landed. */
export interface UntestedMerge {
  sha: string;
  item: string;
  at: string;
}

/**
 * The full-suite run in flight: its ID, the merges it covers (their shas), and after a revert (`firstRound`) the run
 * of the first round and the revert, so its result is the check of the reverted tip.
 */
export interface PendingRun {
  id: string;
  merges: string[];
  reverted: (Reverted & { first: string }) | null;
}

/** The cursor's value: the project, the last tip the full suite ran on, the untested merges, the run in flight. */
interface FullSuiteState {
  project: string | null;
  tested: string | null;
  merges: UntestedMerge[];
  run: PendingRun | null;
  /** How many runs were queued: each batch's run key holds it, so a batch tested again gets a new run. */
  seq: number;
}

const EMPTY: FullSuiteState = { project: null, tested: null, merges: [], run: null, seq: 0 };

/** The cursor's value parsed; none or a value that does not parse is empty. A claim of the inline run before 2026-12-05 is dropped. */
export function parseState(raw: string | null): FullSuiteState {
  if (raw === null) return EMPTY;
  try {
    const v = JSON.parse(raw) as Partial<FullSuiteState>;
    return { project: v.project ?? null, tested: v.tested ?? null, merges: Array.isArray(v.merges) ? v.merges : [], run: v.run ?? null, seq: typeof v.seq === "number" ? v.seq : 0 };
  } catch {
    return EMPTY;
  }
}

/** Why the full suite is due now, or null: `every` untested merges, or the oldest untested merge `waitMinutes` old. */
export function fullSuiteDue(merges: readonly UntestedMerge[], nowMs: number, every: number, waitMinutes: number): string | null {
  if (merges.length === 0) return null;
  if (merges.length >= every) return `${merges.length} untested merges (repo.full_suite_every_merges is ${every})`;
  const age = nowMs - Date.parse(merges[0]!.at);
  return age >= waitMinutes * 60_000 ? `the oldest untested merge landed ${Math.floor(age / 60_000)} minutes ago (repo.full_suite_max_wait_minutes is ${waitMinutes})` : null;
}

/** The batch as a red main names it: each untested merge's short sha and item, oldest first. */
export function batchText(merges: readonly UntestedMerge[]): string {
  return `the untested merges in this batch (the culprit is among them, oldest first): ${merges.map((m) => `\`${m.sha.slice(0, 12)}\` (${m.item})`).join(", ")}`;
}

/** Applies `change` to the cursor with a conditional write, reading again after a lost race; false when every try lost. */
async function update(c: Ctx, change: (s: FullSuiteState) => FullSuiteState | null): Promise<boolean> {
  const store = c.k.d.store;
  for (let i = 0; i < TRIES; i++) {
    const raw = await store.getCursor(FULL_SUITE_CURSOR);
    const next = change(parseState(raw));
    if (next === null) return false;
    if (await store.advanceCursor(FULL_SUITE_CURSOR, raw, JSON.stringify(next))) return true;
  }
  return false;
}

/** A merge landed on the local base: it joins the untested merges, once (a repeat finds it there, or finds it tested). */
export async function noteMerge(c: Ctx, it: { id: string; project: string }, sha: string): Promise<void> {
  const at = new Date(c.k.nowMs()).toISOString();
  await update(c, (s) => (s.tested === sha || s.merges.some((m) => m.sha === sha) ? null : { ...s, project: it.project, merges: [...s.merges, { sha, item: it.id, at }] }));
}

/**
 * Whether the UI check runs on `tip` (design 03-risk), by the merge check's rule: the files changed from `from` (the
 * last tested tip; null: the tip's first parent) to the tip touch one of `repo.ui_check.paths`. Files that cannot be
 * read (no tip, no such read on the sandbox, a failed read) run it.
 */
async function runsUiCheck(c: Ctx, from: string | null, tip: string | null): Promise<boolean> {
  const { repo } = c.k.cfg;
  if (!repo.ui_check) return false;
  const sandbox = c.k.d.sandbox;
  if (tip === null || !canReadChangedFiles(sandbox)) return true;
  const changed = await sandbox.localChangedFiles({ repo: repo.path, to: tip, ...(from === null ? {} : { from }) }).catch(() => null);
  return changed === null || touchesUi(changed, repo.ui_check.paths);
}

/** Queues the full-suite run on `item` (one of the batch, so it shows with its merge) at `tip`; a second call with `key` returns the first run. */
async function enqueue(c: Ctx, item: string, key: string, tip: string | null, from: string | null): Promise<Run> {
  const full_suite = { tip, ui: await runsUiCheck(c, from, tip) };
  const input = { merge_check: { base_ref: c.k.cfg.repo.base_branch, branches: [], full_suite } };
  return (await c.k.d.store.enqueueRun({ work_item_id: item as WorkItemId, kind: MERGE_CHECK, idempotency_key: key, input })).run;
}

/**
 * The poll step. With a run in flight: nothing, unless that run was cancelled or acknowledged without its result
 * applied, which frees the batch for the next poll. Else, when the batch is due (fullSuiteDue, or any untested merge
 * while a red main is open), queues one merge-check run with `full_suite` on the base tip read now (`baseTip`; the UI
 * check by `runsUiCheck` from the last tested tip) and records it in the cursor; it returns at once, and a worker runs
 * the suite under its host test slot. Its key holds the newest merge and the cursor's `seq`, so two replicas queue one
 * run, and the cursor write that records it is conditional on no run in flight.
 */
export async function fullSuiteStep(c: Ctx): Promise<void> {
  const { d, cfg } = c.k;
  if (!d.sandbox) return;
  const s = parseState(await d.store.getCursor(FULL_SUITE_CURSOR));
  if (s.run) {
    const run = await d.store.getRun(s.run.id as RunId);
    if (run && run.status !== "cancelled" && run.acknowledged_at === null) return;
    await update(c, (cur) => (cur.run?.id === s.run!.id ? { ...cur, run: null } : null));
    return;
  }
  if (s.merges.length === 0 || s.project === null) return;
  const due = fullSuiteDue(s.merges, c.k.nowMs(), cfg.repo.full_suite_every_merges ?? EVERY_MERGES, cfg.repo.full_suite_max_wait_minutes ?? MAX_WAIT_MINUTES)
    ?? ((await hasOpenRedMain(c)) ? "a red main is open" : null);
  if (due === null) return;
  const newest = s.merges.at(-1)!;
  const run = await enqueue(c, newest.item, `full-suite:${s.project}:${newest.sha}:${s.seq}`, await c.unit("local-merge").baseTip(), s.tested);
  // A run of this key applied before (the cursor reset since): only the key moves on.
  const pending = run.acknowledged_at === null ? { id: run.id, merges: s.merges.map((m) => m.sha), reverted: null } : null;
  const queued = await update(c, (cur) => (cur.run === null && cur.seq === s.seq ? { ...cur, seq: cur.seq + 1, run: pending } : null));
  if (queued && pending) d.log.info("full suite queued on the base tip", { reason: due, merges: pending.merges.length, run_id: run.id });
}

/**
 * A finished merge-check run with `full_suite` (run-results hands it here): its result is applied once, then the run
 * is acknowledged on its item. A run that is not the cursor's run in flight (a repeat, a stale run) is only
 * acknowledged; a cancelled one frees the batch. The first round (`firstRound`) may revert a batch of one automatic
 * merge: the check of the reverted tip is queued as the next run in flight, and its result is the second round
 * (`revertedRound`). After the last round the batch's merges leave the cursor and the tip checked first is the tested
 * one; merges noted meanwhile stay for the next batch. A fault leaves the run unacknowledged, so the next poll applies
 * it again.
 */
export async function fullSuiteChecked(c: Ctx, run: Run): Promise<void> {
  let applied = false;
  await c.k.guard("full suite result", async () => {
    await apply(c, run);
    applied = true;
  });
  if (applied) await c.unit("transitions").decide(run.work_item_id, () => ({ patch: {}, actor: SYSTEM, reason: "merge_check_done", ack_run: run.id }));
}

async function apply(c: Ctx, run: Run): Promise<void> {
  const s = parseState(await c.k.d.store.getCursor(FULL_SUITE_CURSOR));
  const pending = s.run;
  if (pending?.id !== run.id || s.project === null) return;
  if (run.status === "cancelled") {
    await update(c, (cur) => (cur.run?.id === run.id ? { ...cur, run: null } : null));
    return;
  }
  const first = pending.reverted ? await c.k.d.store.getRun(pending.reverted.first as RunId) : run;
  const round = roundOf(c, first ?? run, "the tip");
  if (pending.reverted) {
    await revertedRound(c, s.project, round, pending.reverted, roundOf(c, run, "the reverted tip"));
  } else {
    const batch = s.merges.filter((m) => pending.merges.includes(m.sha));
    // A red result on a tip main has moved past (design 03-risk): the alert on that tip, no stop and no revert; the batch
    // stays untested, so the open red main makes the next poll queue the suite on the current tip.
    if (round.failed !== null && !round.env && round.tip !== null) {
      const now = await c.unit("local-merge").baseTip();
      if (now !== null && now !== round.tip) {
        await c.unit("local-merge").redMain(s.project, round.tip, `${round.failed}; ${batchText(batch)}`, round.output, undefined, { stop: false });
        await update(c, (cur) => (cur.run?.id === run.id ? { ...cur, run: null } : null));
        return;
      }
    }
    const sole = batch.length === 1 ? await c.unit("local-merge").item(batch[0]!.item as WorkItemId) : null;
    const reverted = await firstRound(c, s.project, sole, batchText(batch), round);
    if (reverted) {
      const again = await enqueue(c, reverted.item, `full-suite:${s.project}:revert:${reverted.revert_sha}`, reverted.revert_sha, null);
      await update(c, (cur) => (cur.run?.id === run.id ? { ...cur, run: { ...pending, id: again.id, reverted: { ...reverted, first: run.id } } } : null));
      return;
    }
  }
  const done = new Set(round.tip === null ? [] : pending.merges);
  await update(c, (cur) => (cur.run?.id !== run.id ? null : { ...cur, tested: round.tip ?? cur.tested, merges: cur.merges.filter((m) => !done.has(m.sha)), run: null }));
}
