// The batched full suite on main (design 03-risk, owner decision 2026-12-05): the merge check runs only the tests a
// change reaches (design 04-pre-push-gates, test tiers), so the full check list runs on the local base tip after
// merges, in batches: once `repo.full_suite_every_merges` merges are untested, or once the oldest untested merge is
// `repo.full_suite_max_wait_minutes` old, whichever comes first, and at once after a merge while a red main is open.
// It runs as the red-main check (red-main.ts) under a host test slot. The untested merges and the claim live in one
// store cursor, each change a conditional write, so another replica or a repeat runs nothing twice; nothing is kept
// in process. Its I/O (the store's cursor and slot calls) is inline, as red-main.ts's.

import type { Ctx } from "../context.js";
import { hasOpenRedMain, hostSlotCap, redMainCheck } from "./red-main.js";
import type { LocalMergeUnit } from "./local-merge.unit.js";

type WorkItem = NonNullable<Awaited<ReturnType<LocalMergeUnit["item"]>>>;
type RunId = Parameters<Ctx["k"]["d"]["store"]["takeTestSlot"]>[0]["holder"];

/** The store cursor holding the batch (one local base per controller). */
export const FULL_SUITE_CURSOR = "full_suite";
/** The host test slot holder of the full suite, as a run's holder is its run ID. */
const HOLDER = "full-suite" as RunId;
/** Defaults of `repo.full_suite_every_merges` and `repo.full_suite_max_wait_minutes` (fullSuiteConfig in load-config.ts). */
const EVERY_MERGES = 5;
const MAX_WAIT_MINUTES = 60;
/** Conditional writes tried before a lost race gives up until the next merge or poll. */
const TRIES = 3;

/** A merge not yet covered by a full suite run: its merge commit, its item and when it landed. */
export interface UntestedMerge {
  sha: string;
  item: string;
  at: string;
}

/** The cursor's value: the project, the last tip the full suite ran on, the untested merges, and a claim while it runs. */
export interface FullSuiteState {
  project: string | null;
  tested: string | null;
  merges: UntestedMerge[];
  /** A run in progress: until when its claim holds (an ISO time); a claim past it is free again. */
  claim: { until: string } | null;
}

const EMPTY: FullSuiteState = { project: null, tested: null, merges: [], claim: null };

/** The cursor's value parsed; none or a value that does not parse is empty. */
export function parseState(raw: string | null): FullSuiteState {
  if (raw === null) return EMPTY;
  try {
    const v = JSON.parse(raw) as Partial<FullSuiteState>;
    return { project: v.project ?? null, tested: v.tested ?? null, merges: Array.isArray(v.merges) ? v.merges : [], claim: v.claim ?? null };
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
export async function noteMerge(c: Ctx, it: Pick<WorkItem, "id" | "project">, sha: string): Promise<void> {
  const at = new Date(c.k.nowMs()).toISOString();
  await update(c, (s) => (s.tested === sha || s.merges.some((m) => m.sha === sha) ? null : { ...s, project: it.project, merges: [...s.merges, { sha, item: it.id, at }] }));
}

/**
 * The poll step: when the batch is due (fullSuiteDue, or any untested merge while a red main is open) and no claim
 * holds, takes a host test slot (none free: the next poll asks again), claims the batch, and runs the red-main check
 * on the base tip (redMainCheck). The automatic merge of a batch of one may be reverted as before; a larger batch is
 * named in the red main. After the check the batch's merges leave the cursor and the tip is the tested one; merges
 * that landed meanwhile stay for the next batch. A check that throws keeps the batch for the next poll.
 */
export async function fullSuiteStep(c: Ctx): Promise<void> {
  const { d, cfg } = c.k;
  if (!d.sandbox) return;
  const now = c.k.nowMs();
  const s = parseState(await d.store.getCursor(FULL_SUITE_CURSOR));
  if (s.merges.length === 0 || (s.claim && Date.parse(s.claim.until) > now)) return;
  const due = fullSuiteDue(s.merges, now, cfg.repo.full_suite_every_merges ?? EVERY_MERGES, cfg.repo.full_suite_max_wait_minutes ?? MAX_WAIT_MINUTES)
    ?? ((await hasOpenRedMain(c)) ? "a red main is open" : null);
  if (due === null) return;
  // The claim and the slot cover the check, its revert and the check of the reverted tip, each up to the run timeout.
  const hold_ms = 3 * cfg.run_timeout_ms;
  if (!(await d.store.takeTestSlot({ holder: HOLDER, cap: hostSlotCap(c), lease_ms: hold_ms }))) return;
  try {
    const batch = s.merges;
    const claimed = await update(c, (cur) =>
      cur.claim && Date.parse(cur.claim.until) > now ? null : { ...cur, claim: { until: new Date(now + hold_ms).toISOString() } });
    if (!claimed || s.project === null) return;
    d.log.info("full suite on the base tip", { reason: due, merges: batch.length });
    let tested: string | null = null;
    try {
      const sole = batch.length === 1 ? await c.unit("local-merge").item(batch[0]!.item as WorkItem["id"]) : null;
      tested = await redMainCheck(c, s.project, sole, batchText(batch));
    } finally {
      const done = new Set(tested === null ? [] : batch.map((m) => m.sha));
      await update(c, (cur) => ({ ...cur, tested: tested ?? cur.tested, merges: cur.merges.filter((m) => !done.has(m.sha)), claim: null }));
    }
  } finally {
    await d.store.releaseTestSlot(HOLDER).catch(() => false);
  }
}
