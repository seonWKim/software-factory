// The merge queue (RFC 0015 §7 Merge queue, M8): one MergeQueue actor per project and base branch. A change enters
// only when it is ready (reviewed, its own checks green: merge_pending) and approved (`factory merge`, or auto mode
// where its tier allows), so a change waiting on a person is never in it. Each entry is checked as it will land
// (base + the entries ahead + this change) by a `merge-check` run on a worker; the first `merge_queue.depth` entries
// are checked at once (speculative depth; solo default 1). The head lands once its check passed, through the
// `before_merge` hooks; red removes the entry with the reason and rebuilds the entries behind it. A red for failing
// checks also sends the item back to an implement run as a loop (counted by loop_count, limited by max_loops); any
// other red returns it from merge_queued to merge_pending. A red base (`base_red`: the UI check fails on the base alone, design 03-risk)
// blames no change: the entry stays queued, held until the base moves, and red main is raised once per base sha. A
// check that does not come back in time is ended by the delayed MergeCheckTimedOut message the unit emits when it
// starts it. Each check stores the base tip it started on; when the base moves while it runs (a hand push), the next
// step cancels its run and checks the entry again at its place on the new base (the landing still refuses a moved base).
// Two or more waiting entries are checked as one batch of up to 5 by one run (design 10-event-driven, `decideBatch`).
//
// Crash safety: every write is keyed or conditional, so each step may run again. A checking entry whose run is
// missing (the process died before it was queued) gets it again. The landing is an outbound delivery keyed by the
// entry's check (RFC 0015 M8): the queue stays `merging` until its DeliveryCompleted, a landing whose process died
// is taken over after a lease and finds its keyed request (applied once delivered, never requested twice), and a
// landing that threw leaves its entry `merging` for the next step. A result or timer of a check that was replaced
// moves nothing: every such move names the run.

import { sha256Hex } from "../../../shared/hash.js";
import { runKey } from "../../../shared/policy.js";
import type { EntryFields, MergeQueue, MergeQueueEntry } from "../../actors/merge-queue/merge-queue.store.js";
import { MergeQueueStore } from "../../actors/merge-queue/merge-queue.store.js";
import { BATCH_CAP, BATCH_KEY, decideBatch } from "../../actors/merge-queue/merge-queue.batch.js";
import { LIVE_ENTRY_STATES } from "../../actors/merge-queue-entry/merge-queue-entry.actor.js";
import { mergeOutcome, type ActionRow } from "../../../outbound/index.js";
import { MERGE_CHECK_TIMED_OUT } from "../../topics/controller-events.topic.js";
import { AUTO, SYSTEM } from "../support.js";
import { baseMoveKeeps } from "./base-move.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";
import type { UnitOperations } from "../../router/unit.js";

// The legacy types through the units that own them, so this unit imports no legacy module.
type WorkItem = NonNullable<Awaited<ReturnType<UnitOperations["local-merge"]["item"]>>>;
type WorkItemId = WorkItem["id"];
type Run = Parameters<UnitOperations["run-results"]["apply"]>[0];

/** The run kind that checks an entry's merged result (src/worker/runs/merge-check/). */
const MERGE_CHECK = "merge-check";
/** The state change that sends an item whose merged result failed its checks back to implement (a loop start). */
const MERGE_CHECK_FAILED = "merge_check_failed";
/** How long a timer message's key is kept: past any check's time limit. */
const TIMER_KEY_TTL_MS = 30 * 24 * 3_600_000;

/**
 * Why the queue took no new entry: `already`, the item has a live entry under another key (a second merge, which
 * changes nothing and is not posted; the text names the entry's state), or `refusal`, posted and returned.
 */
export type QueueRefusal = { readonly already: string } | { readonly refusal: string };

/** The words of a second merge of an item already in the queue (web/src/api/items.ts `alreadyQueued` reads them). */
function alreadyQueued(item: WorkItem, state: string): string {
  return `${item.id} is already in the merge queue (${state})`;
}

/** The merge queue: entry, check, land or remove, rebuild. */
export class MergeQueueUnit {
  constructor(private readonly c: Ctx) {}

  private store(): MergeQueueStore {
    const db = this.c.k.db;
    if (!db) throw new Error("the merge queue needs a SQL store (SQLite)");
    return new MergeQueueStore(db, () => new Date(this.c.k.nowMs()).toISOString());
  }

  /** The queue of this controller's project and base branch. */
  private queueOf() {
    return this.store().queue(this.c.k.project(), this.c.k.cfg.repo.base_branch);
  }

  /**
   * How long a check may take before MergeCheckTimedOut ends it: every attempt the reaper may give its run, each up
   * to the run timeout plus a lease to notice a dead worker plus the longest retry backoff before it is claimed again.
   */
  checkTimeoutMs(): number {
    const { run_timeout_ms, lease_ms, retry_max_ms } = this.c.k.cfg;
    return this.c.k.settings(this.c.k.project()).max_attempts * (run_timeout_ms + lease_ms + retry_max_ms);
  }

  /**
   * Puts a ready, approved change at the end of the queue and starts its check when it is within the speculative
   * depth. `by` is the approver's user id or `system:auto`; `key` keys the replies (one entry per key, so a replayed
   * command is the same entry). While its entry is live the item is at merge_queued: moved there (`mergeEntered`,
   * the merge key on the state change) before the first check runs, so a removal finds it there and returns it to
   * merge_pending; a dashboard Merge moved it already. Returns `already` for an item with a live entry under another
   * key (a second merge: nothing changes), the refusal (an automatic merge of a change whose latest review could not
   * check its UI: `ui_unverified`, design 04-agents), or null.
   */
  async enter(item: WorkItem, by: string, key: string, detail: Record<string, unknown>): Promise<QueueRefusal | null> {
    if (by === AUTO.id && (await this.uiUnverified(item.id))) {
      return { refusal: `its review could not check the UI (\`ui_unverified\`), so it needs a human look; a person merges it: \`factory merge ${item.id}\` (approver role)` };
    }
    const q = await this.queueOf();
    const entry_id = `mqe_${sha256Hex(`${item.id}\n${key}`, 24)}`;
    const r = await this.store().enter({ entry_id, queue_id: q.queue_id, work_item_id: item.id, entered_by: by, merge_key: key, detail });
    if ("refused" in r) return { already: alreadyQueued(item, r.refused.state) };
    // On every try while the entry is live, so a crash between the entry and the move moves it on the replay.
    if (LIVE_ENTRY_STATES.includes(r.entry.state)) await this.c.unit("app-requests").mergeEntered(item.id, by, { merge_key: key });
    if (r.created) {
      const ahead = (await this.store().live(q.queue_id)).filter((e) => e.seq < r.entry.seq).length;
      await this.c.unit("outbox").post(item, item.source,
        `The change is in the merge queue${ahead > 0 ? ` behind ${ahead} other${ahead === 1 ? "" : "s"}` : ""}: it lands once its merged result passes the checks.`,
        `<!-- factory:merge-queued:${key} -->`);
    }
    await this.advance();
    return null;
  }

  /**
   * Whether the item's latest review verdict set `ui_unverified`: its UI change could not be checked. A later review
   * that ran no agent (an unchanged head, an empty diff) holds no verdict, so it never counts and never clears the flag.
   */
  private async uiUnverified(id: WorkItemId): Promise<boolean> {
    const last = (await this.c.k.reader.listRuns(id))
      .filter((r) => r.kind === "review" && r.outcome?.status === "succeeded" && r.outcome.data.review != null)
      .at(-1);
    // Read the stored verdict's field directly (shared/outputs.ts parses it the same way: true or absent).
    return last?.outcome?.status === "succeeded" && (last.outcome.data.review as { ui_unverified?: unknown }).ui_unverified === true;
  }

  /**
   * Moves the queue on: an entry whose item no longer waits for a merge (closed, sent back) leaves; a head whose
   * check passed lands, and so does a head left landing (a throw) or a landing whose process died (past a lease);
   * each queued entry within the depth gets its check, on the base plus every entry ahead of it, and a checking one
   * whose run is missing gets its run again. Safe to run twice: every move is conditional, and a check's run and
   * timer are keyed by the entry's version.
   */
  async advance(): Promise<void> {
    const s = this.store();
    const q = await this.queueOf();
    if (q.state === "merging" && this.c.k.nowMs() - Date.parse(q.updated_at) < this.c.k.cfg.lease_ms) return;
    const items = new Map<string, WorkItem>();
    for (const e of await s.live(q.queue_id)) {
      // A landing entry's item closes as it lands: only the landing decides on it.
      if (e.state === "merging") continue;
      const item = await this.c.unit("local-merge").item(e.work_item_id as WorkItemId);
      // Waiting for its merge: merge_queued once its entry was made (merge_pending until then).
      if (item && this.c.unit("commands").merge.waits(item) && item.change_ref === null) items.set(e.entry_id, item);
      else await this.leave(e, "the item no longer waits for a merge", false);
    }
    let live = await s.live(q.queue_id);
    const head = live[0];
    if (q.state === "merging" || head?.state === "passed" || head?.state === "merging") return this.land(q, head);
    const inBatch = (l: readonly MergeQueueEntry[]) => l.some((e) => e.batch_id !== null);
    if (await this.restartStale(inBatch(live) ? live : live.slice(0, this.c.k.cfg.merge_queue_depth))) live = await s.live(q.queue_id);
    // Two or more waiting entries are checked as one batch, which replaces the speculative depth (design 10-event-driven).
    if (inBatch(live)) {
      await this.ensureBatches(live, items);
      return this.settle(q.queue_id);
    }
    if (await this.formBatch(live, items)) return this.settle(q.queue_id);
    const window = live.slice(0, this.c.k.cfg.merge_queue_depth);
    // An entry held on a red base, and every queued entry behind it, waits until the base moves (design 03-risk).
    let held = false;
    let tip: Promise<string | null> | null = null;
    for (const [i, e] of window.entries()) {
      const upTo = window.slice(0, i + 1).map((x) => items.get(x.entry_id));
      if (!upTo.every((it) => it !== undefined)) continue;
      if (e.state === "queued" && e.base_sha !== null && (await (tip ??= this.c.unit("local-merge").baseTip())) === e.base_sha) held = true;
      if (e.state === "queued" && held) continue;
      if (e.state === "queued") await this.check(e, upTo as WorkItem[]);
      else if (e.state === "checking" && e.run_key !== null) await this.ensureRun(e.entry_id, e.run_key, upTo as WorkItem[]);
    }
    await this.settle(q.queue_id);
  }

  /**
   * Starts the check of `e` on the base plus `items` (the entries ahead, then its own). The timer first, then the
   * move, then the run: a crash after the timer leaves a queued entry (checked again, the same keys), one after the
   * move a checking entry with its timer (its run is queued again by `advance`).
   */
  private async check(e: MergeQueueEntry, items: readonly WorkItem[]): Promise<void> {
    const run_key = `${e.entry_id}:check:v${e.version}`;
    await this.timer(e, run_key, `${run_key}:timeout`);
    const base_sha = await this.c.unit("local-merge").baseTip();
    if (!(await this.store().move(e.entry_id, "queued", "checking", { run_key, base_sha }))) return;
    await this.queueRun(e.entry_id, run_key, items);
  }

  /** The delayed MergeCheckTimedOut that ends a check of `e` that never comes back. */
  private timer(e: MergeQueueEntry, run_key: string, idempotency_key: string): Promise<unknown> {
    return this.c.k.emit({
      type: MERGE_CHECK_TIMED_OUT, subject: e.queue_id, idempotency_key, idempotency_key_ttl_ms: TIMER_KEY_TTL_MS,
      not_before: new Date(this.c.k.nowMs() + this.checkTimeoutMs()).toISOString(), payload: { entry_id: e.entry_id, run_key },
    });
  }

  /** Two or more waiting entries, none checking or held on a red base: the first `BATCH_CAP` start one batch (its id from the members, so a second replica forms the same). */
  private async formBatch(live: readonly MergeQueueEntry[], items: ReadonlyMap<string, WorkItem>): Promise<boolean> {
    if (live.length < 2 || !live.every((e) => e.state === "queued")) return false;
    const tip = await this.c.unit("local-merge").baseTip();
    if (live.some((e) => e.base_sha !== null && e.base_sha === tip)) return false;
    const members = live.slice(0, BATCH_CAP);
    await this.startBatch(`mqb_${sha256Hex(members.map((e) => `${e.entry_id}:v${e.version}`).join("\n"), 24)}`, members, "queued", items);
    return true;
  }

  /** Puts `members` (in state `from`) into the batch: a timer each, one run key, the base tip; then its run is queued. Each move is conditional, so a second replica moves each once. */
  private async startBatch(batch_id: string, members: readonly MergeQueueEntry[], from: "queued" | "checking", items: ReadonlyMap<string, WorkItem>): Promise<void> {
    const run_key = `${batch_id}${BATCH_KEY}`;
    const base_sha = await this.c.unit("local-merge").baseTip();
    for (const e of members) {
      await this.timer(e, run_key, `${e.entry_id}:${run_key}:timeout`);
      await this.store().move(e.entry_id, from, "checking", { run_key, base_sha, batch_id }, from === "checking" ? (e.run_key ?? undefined) : undefined);
    }
    await this.ensureBatches(await this.store().live(members[0]!.queue_id), items);
  }

  /** Each batch whose run is missing (not queued yet, or the process died before it) gets it, on its checking members. */
  private async ensureBatches(live: readonly MergeQueueEntry[], items: ReadonlyMap<string, WorkItem>): Promise<void> {
    const batches = new Map<string, MergeQueueEntry[]>();
    for (const e of live) if (e.state === "checking" && e.batch_id !== null && e.run_key !== null) batches.set(e.run_key, [...(batches.get(e.run_key) ?? []), e]);
    for (const [run_key, members] of batches) {
      const its = members.map((e) => items.get(e.entry_id));
      if (its.every((it) => it !== undefined)) await this.ensureRun(members.at(-1)!.entry_id, run_key, its as WorkItem[]);
    }
  }

  /**
   * Checks started on a base that has moved since (a hand push): each such entry is stopped and goes back to queued
   * at its place, its run cancelled to free its test slot, and the entries checked with it ahead are rebuilt the same
   * way; `advance` then checks them again on the new base in the same step. An entry whose stored base is unknown
   * (null) runs on. Conditional on the entry's run, so a repeat or another replica restarts it once. True when any
   * entry moved.
   */
  private async restartStale(window: readonly MergeQueueEntry[]): Promise<boolean> {
    const started = window.filter((e) => e.state === "checking" && e.base_sha !== null);
    if (started.length === 0) return false;
    const tip = await this.c.unit("local-merge").baseTip();
    let moved = false;
    for (const e of started) {
      if (tip === null || e.base_sha === tip) continue;
      if (!(await this.store().move(e.entry_id, "checking", "queued", { run_key: null, base_sha: null }, e.run_key ?? undefined))) continue;
      this.c.k.d.log.info("merge check restarted: the base moved", { work_item_id: e.work_item_id, entry_id: e.entry_id, checked: e.base_sha, tip });
      moved = true;
      for (const x of [e, ...(await this.rebuild(e))]) await this.cancelCheck(x);
    }
    return moved;
  }

  /** Cancels the item's queued and running runs (its stale merge-check) while it still waits for its merge. */
  private async cancelCheck(e: MergeQueueEntry): Promise<void> {
    await this.c.unit("transitions").decide(e.work_item_id as WorkItemId, (it) => (this.c.unit("commands").merge.waits(it)
      ? { patch: {}, actor: SYSTEM, reason: "merge_check_queued", detail: { entry_id: e.entry_id, restarted: true }, cancel_queued_runs: true, cancel_running_runs: true }
      : null));
  }

  /** A checking entry's run, queued again when it is missing (the process died before it, or the transition gave up). */
  private async ensureRun(entry_id: string, run_key: string, items: readonly WorkItem[]): Promise<void> {
    const item = items.at(-1)!;
    if ((await this.c.k.reader.listRuns(item.id)).some((r) => r.idempotency_key === run_key)) return;
    await this.queueRun(entry_id, run_key, items);
  }

  private async queueRun(entry_id: string, run_key: string, items: readonly WorkItem[]): Promise<void> {
    const branches = items.map((it) => this.c.unit("local-merge").branchOf(it));
    await this.c.unit("transitions").decide(items.at(-1)!.id, (it) => (this.c.unit("commands").merge.waits(it)
      ? {
          patch: {}, actor: SYSTEM, reason: "merge_check_queued", detail: { entry_id },
          enqueue: { kind: MERGE_CHECK, idempotency_key: run_key, input: { merge_check: { base_ref: this.c.k.cfg.repo.base_branch, branches } } },
        }
      : null));
  }

  /** The queue's state from its entries, unless it is landing: checking while a check is out, else idle. */
  private async settle(queue_id: string): Promise<void> {
    const s = this.store();
    const q = await this.queueOf();
    if (q.state === "merging") return;
    const out = (await s.live(queue_id)).some((e) => e.state === "checking");
    await s.setQueue(queue_id, q.state, out ? "checking" : "idle");
  }

  /**
   * A finished merge-check run (from run-results): green passes the entry (it lands once at the head), red removes
   * it. A run of an entry that left or was rebuilt meanwhile changes nothing. The run is acked once decided; a
   * decision that threw (a store error) leaves it unacked, so the next runs step decides on it again.
   */
  async checked(run: Run): Promise<void> {
    let decided = false;
    await this.c.k.guard("merge check result", async () => {
      await this.decideCheck(run);
      decided = true;
    });
    if (!decided) return;
    await this.c.unit("transitions").decide(run.work_item_id, () => ({ patch: {}, actor: SYSTEM, reason: "merge_check_done", ack_run: run.id }));
  }

  /** A finished batch run (`decideBatch`, design 10-event-driven). */
  private async decideBatch(run: Run): Promise<void> {
    const lm = this.c.unit("local-merge");
    const key = run.idempotency_key;
    const moved = await decideBatch<WorkItem>(run, {
      store: this.store(), base: this.c.k.cfg.repo.base_branch,
      item: (id) => lm.item(id as WorkItemId), branchOf: (it) => lm.branchOf(it),
      startResolve: (id, base_sha) => lm.startLocalResolve(id as WorkItemId, base_sha, "merge_check_conflict"),
      leave: (e, reason) => this.leave(e, reason, true, key, false),
      baseRed: (e, d) => this.baseRed(e, d), checksRed: (e, d) => this.checksRed(e, run, d),
      startBatch: (id, members, items) => this.startBatch(id, members, "checking", items),
    });
    if (moved) await this.advance();
  }

  private async decideCheck(run: Run): Promise<void> {
    if (run.idempotency_key.includes(BATCH_KEY)) return this.decideBatch(run);
    const s = this.store();
    const e = await s.byRun(run.idempotency_key);
    if (!e || e.state !== "checking" || e.run_key !== run.idempotency_key) return;
    if (run.outcome?.status !== "succeeded") {
      const code = run.outcome?.status === "failed" ? run.outcome.error_code : run.status;
      return this.red(e, `its merge check could not run (\`${code}\`); run \`factory merge\` again`);
    }
    const d = run.outcome.data;
    if (d.result !== "green") {
      const base = this.c.k.cfg.repo.base_branch;
      if (d.why === "checks") return this.checksRed(e, run, d);
      if (d.why === "base_red") return this.baseRed(e, d);
      const why = `the merged commit conflicts in ${(Array.isArray(d.conflicts) ? d.conflicts : []).map((f) => `\`${String(f)}\``).join(", ")}`;
      return this.red(e, `${why}, so \`${base}\` did not move and the change left the merge queue; fix it on the branch and run the merge again`);
    }
    // The base the landing must find: the checked base when no entry was ahead of it; else the commit the last
    // entry ahead landed as, which that landing writes (see landHead), so it is left as it is here.
    const branches = (run.input?.merge_check as { branches?: unknown[] } | undefined)?.branches ?? [];
    const heads = d.heads !== null && typeof d.heads === "object" ? (d.heads as Record<string, string>) : {};
    const set: EntryFields = branches.length === 1 ? { heads, base_sha: String(d.base_sha) } : { heads };
    if (!(await s.move(e.entry_id, "checking", "passed", set, e.run_key))) return;
    await this.advance();
  }

  /**
   * Lands the head entry, whose check passed (or which was left landing): the queue is taken (conditional on the
   * version read, so a stale `merging` is taken over once). It stays `merging` while the merge delivery is out
   * (RFC 0015 M8: outbound makes the merge, `mergeDelivered` applies it and gives the queue back); a landing that
   * requested nothing gives it back here, to its version only.
   */
  private async land(q: MergeQueue, head: MergeQueueEntry | undefined): Promise<void> {
    const s = this.store();
    if (!(await s.setQueue(q.queue_id, q.state, "merging", q.version))) return;
    let out = false;
    try {
      if (head && (head.state === "merging" || (head.state === "passed" && (await s.move(head.entry_id, "passed", "merging"))))) {
        out = await this.landHead({ ...head, state: "merging" });
      }
    } finally {
      if (!out) await s.setQueue(q.queue_id, "merging", "idle", q.version + 1);
    }
    if (!out) await this.advance();
  }

  /** The key of an entry's merge delivery: one per check, so an entry checked again after `moved` lands anew. */
  private mergeKey(e: MergeQueueEntry): string {
    return `merge:${e.entry_id}:${e.run_key ?? "unchecked"}`;
  }

  /**
   * The landing: an automatic entry only while auto mode still may merge it, then the `before_merge` hooks (a veto
   * removes it), then the merge as an outbound delivery (`LocalMergeUnit.requestMerge`, keyed by the entry's check),
   * which moves the base only while it is at the checked commit (`base_sha`) and the branch at the head that was
   * checked. A landing taken over or repeated while its merge is out decides nothing again: the keyed request is
   * found, and applied once delivered. Returns whether the landing holds the queue (a merge out, or settled here).
   */
  private async landHead(e: MergeQueueEntry): Promise<boolean> {
    const lm = this.c.unit("local-merge");
    const key = this.mergeKey(e);
    const sent = await this.c.k.actionByKey(key);
    if (sent !== null) {
      if (sent.delivered_at !== null) await this.mergeDelivered(sent);
      return true;
    }
    const id = e.work_item_id as WorkItemId;
    const base = this.c.k.cfg.repo.base_branch;
    const off = e.entered_by === AUTO.id ? await lm.autoRefusal(id) : null;
    if (off !== null) {
      await this.leave(e, `${off}, so \`${base}\` did not move and the change left the merge queue`, true);
      return false;
    }
    const hooks = await this.c.k.hooks.beforeMerge(e.work_item_id, null, new Date(this.c.k.nowMs()).toISOString());
    if (!hooks.allowed) {
      await this.leave(e, `${hooks.reason}, so \`${base}\` did not move and the change left the merge queue`, true);
      return false;
    }
    const item = await lm.item(id);
    const head = item ? (e.heads[lm.branchOf(item)] ?? null) : null;
    const base_sha = await this.keptBase(e, head);
    const r = await lm.requestMerge(id, e.entered_by, key, { entry_id: e.entry_id, run_key: e.run_key }, base_sha, head);
    if (r === "requested") return true;
    if (r === "landed") return this.landed(e, (await lm.item(id))?.merge_sha ?? null);
    await this.leave(e, r, true);
    return false;
  }

  /**
   * The base the landing expects. When the base moved since the check, a passed entry whose check cannot be affected
   * keeps its result and expects the new tip (`baseMoveKeeps`, design 10-event-driven); any other entry, and any doubt
   * (a batch, an entry checked with it behind, a missing run or a read that failed), keeps the checked base, so the
   * landing finds the move and the entry is checked again.
   */
  private async keptBase(e: MergeQueueEntry, head: string | null): Promise<string | null> {
    const lm = this.c.unit("local-merge");
    const { repo } = this.c.k.cfg;
    const tip = await lm.baseTip();
    if (tip === null || e.base_sha === null || e.base_sha === tip || head === null || e.batch_id !== null) return e.base_sha;
    if ((await this.behind(e)).length > 0) return e.base_sha;
    const run = (await this.c.k.reader.listRuns(e.work_item_id as WorkItemId)).find((r) => r.idempotency_key === e.run_key);
    const recorded = run?.outcome?.status === "succeeded" ? (run.outcome.data.test_selection as { full?: unknown; files?: unknown } | undefined) : undefined;
    const checked = recorded && typeof recorded.full === "boolean" && Array.isArray(recorded.files) ? { full: recorded.full, files: recorded.files.map(String) } : null;
    const d = await baseMoveKeeps({ sandbox: this.c.k.d.sandbox, repo: repo.path, base_branch: repo.base_branch, selection: repo.test_selection, base_sha: e.base_sha, tip, head, checked });
    if (!d.keep) {
      this.c.k.d.log.info("merge check redone: the base moved", { work_item_id: e.work_item_id, entry_id: e.entry_id, checked: e.base_sha, tip, why: d.why });
      return e.base_sha;
    }
    if (!(await this.store().move(e.entry_id, "merging", "merging", { base_sha: tip }))) return e.base_sha;
    this.c.k.d.log.info("merge check kept: the base moved where its tests do not reach", { work_item_id: e.work_item_id, entry_id: e.entry_id, checked: e.base_sha, tip });
    return tip;
  }

  /**
   * DeliveryCompleted of a merge (from the outbox unit), or a landing that found its merge delivered: a merge closes
   * the item (`LocalMergeUnit.merged`) and the entry is merged; a moved base or branch sends it and every entry
   * checked with it ahead back to be checked; a refusal removes it. Then the queue is given back and moves on. Only
   * the entry still landing under that check changes, so a redelivered or late result changes nothing. A close that
   * did not apply throws: the delivery result is handled again, or the landing's takeover applies it.
   */
  async mergeDelivered(row: ActionRow): Promise<void> {
    const e = await this.store().entry(String(row.args.entry_id));
    const r = mergeOutcome(row);
    if (!e || e.state !== "merging" || e.run_key !== (row.args.run_key ?? null) || r === null) return;
    if (r.merged) {
      const landed = await this.c.unit("local-merge").merged(e.work_item_id as WorkItemId, e.entered_by, e.merge_key, r, e.detail);
      if (landed === "landed") await this.landed(e, r.sha);
      else if (await this.leave(e, landed, true)) await this.release(e);
      return;
    }
    // The base or the branch moved between the check and the landing (a merge outside the queue, a commit on the
    // branch): checked again on the new base, and so is every entry checked with it ahead.
    if ("moved" in r) {
      if (!(await this.store().move(e.entry_id, "merging", "queued", { run_key: null, base_sha: null }))) return;
      await this.rebuild(e);
      return this.release(e);
    }
    if (await this.leave(e, r.refused, true)) await this.release(e);
  }

  /** The entry landed as `merge_sha`: each entry behind it checked with it ahead learns that base. */
  private async landed(e: MergeQueueEntry, merge_sha: string | null): Promise<boolean> {
    const s = this.store();
    if (!(await s.move(e.entry_id, "merging", "merged"))) return true;
    // Checking or passed: a result that comes back meanwhile keeps this base (it writes none of its own).
    for (const behind of await this.behind(e)) await s.move(behind.entry_id, ["checking", "passed"], behind.state, { base_sha: merge_sha });
    await this.release(e);
    return true;
  }

  /**
   * The landing is over: the queue is given back and moves on. The landed merge is noted for the batched full suite
   * on main (design 03-risk) where the local merge closes its item, not here.
   */
  private async release(e: MergeQueueEntry): Promise<void> {
    await this.store().setQueue(e.queue_id, "merging", "idle");
    await this.advance();
  }

  /** The entries behind `e` whose check ran with `e` ahead: checking, or passed and waiting for it to land. */
  private async behind(e: MergeQueueEntry): Promise<MergeQueueEntry[]> {
    return (await this.store().live(e.queue_id)).filter((x) => x.seq > e.seq && (x.state === "checking" || x.state === "passed"));
  }

  /**
   * Every entry checked with `e` ahead goes back to be checked again (its old run's result then changes nothing).
   * Returns the entries it moved.
   */
  private async rebuild(e: MergeQueueEntry): Promise<MergeQueueEntry[]> {
    const moved: MergeQueueEntry[] = [];
    for (const x of await this.behind(e)) if (await this.store().move(x.entry_id, x.state, "queued", { run_key: null, base_sha: null })) moved.push(x);
    return moved;
  }

  /**
   * A red check for failing checks on the merged result: the item goes back to an implement run as a loop
   * (`merge_check_failed`: stage RUNNING, loop_count + 1, the run keyed by the new loop), or at `max_loops` blocks on
   * a human (a base reconcile neither: it only returns to merge_pending); then the entry leaves with the reason. Both name the failing tests, or with none the command and its exit
   * text; the state change keeps the output tail. The item first, conditional on it still waiting for the merge: a crash after it leaves an entry whose item
   * no longer waits, which the next step removes; a repeat changes nothing.
   */
  private async checksRed(e: MergeQueueEntry, run: Run, d: Record<string, unknown>): Promise<void> {
    const base = this.c.k.cfg.repo.base_branch;
    const limit = this.c.k.cfg.max_loops;
    const tests = (Array.isArray(d.failing_tests) ? d.failing_tests : []).map(String);
    const command = String(d.command);
    const how = String(d.how);
    // The tail as the run kept it (egress-scanned there; null when flagged).
    const tail = typeof d.output_tail === "string" ? d.output_tail : null;
    const what = tests.length > 0
      ? `the merged commit failed its checks; failing tests: ${tests.map((t) => `\`${t.replace(/`/g, "'")}\``).join(", ")}`
      : `\`${command}\` ${how} on the merged commit`;
    let next = `fix it on the branch and run the merge again`;
    await this.c.unit("transitions").decide(e.work_item_id as WorkItemId, (it) => {
      if (!this.c.unit("commands").merge.waits(it)) return null;
      // A base reconcile has no spec to implement (design 05-sources): it returns to merge_pending, and Needs you asks the owner.
      if (this.c.unit("local-merge").reconcileOf(it)) {
        next = "the reconcile moved nothing; resolve it by hand";
        return null;
      }
      const loop = it.loop_count + 1;
      const detail = { entry_id: e.entry_id, run_id: run.id, command, how, failing_tests: JSON.stringify(tests), output_tail: tail };
      if (loop >= limit) {
        next = `that makes ${loop} loops (limit \`max_loops\` = ${limit}), so the factory started no implement run; a human needs to decide`;
        return { patch: { blocked_on: "human", blocked_reason: "max_loops" }, actor: SYSTEM, reason: "max_loops", detail };
      }
      next = `the factory sent it back to the implementer (loop ${loop} of ${limit})`;
      return {
        patch: { stage: "RUNNING", blocked_on: "none", blocked_reason: null, loop_count: loop },
        actor: SYSTEM,
        reason: MERGE_CHECK_FAILED,
        detail,
        enqueue: { kind: "implement", idempotency_key: runKey({ ...it, loop_count: loop }, "implement") },
      };
    });
    return this.red(e, `${what}, so \`${base}\` did not move and the change left the merge queue; ${next}`);
  }

  /**
   * A red base (`base_red`, design 03-risk): the UI check failed on the base alone too, so the change is not to blame.
   * The entry goes back to queued, held on the base tip the controller reads now (else the checked base): no loop,
   * no removal, and it is not checked again until the base moves (`advance`). The entries checked with it ahead are
   * rebuilt. Then red main is raised on the checked base: one alert, one fix item, and auto mode stopped in auto mode.
   * Conditional on the entry's run, so a repeat or a late result changes nothing.
   */
  private async baseRed(e: MergeQueueEntry, d: Record<string, unknown>): Promise<void> {
    const lm = this.c.unit("local-merge");
    const checked = String(d.base_sha);
    const hold = (await lm.baseTip()) ?? checked;
    if (!(await this.store().move(e.entry_id, "checking", "queued", { base_sha: hold }, e.run_key ?? undefined))) return;
    await this.rebuild(e);
    const base = this.c.k.cfg.repo.base_branch;
    const tail = typeof d.output_tail === "string" && d.output_tail !== "" ? `\n\n\`\`\`\n${d.output_tail.replace(/```/g, "'''")}\n\`\`\`` : "";
    const what = `\`${String(d.command)}\` ${String(d.how)} on \`${base}\` at \`${checked}\` with no change merged onto it`;
    const item = await lm.item(e.work_item_id as WorkItemId);
    if (item) {
      await this.c.unit("outbox").post(item, item.source,
        `${what}, so the change is not to blame: it stays in the merge queue and is checked again once \`${base}\` moves.`,
        `<!-- factory:merge-held:${e.merge_key}:${checked} -->`);
    }
    await this.c.k.guard("red main", () => lm.redMain(this.c.k.project(), checked, `${what}.${tail}`));
    await this.advance();
  }

  /** A red check of the entry's current run: it leaves with the reason, the entries behind it are rebuilt, the queue moves on. */
  private async red(e: MergeQueueEntry, reason: string): Promise<void> {
    if (!(await this.leave(e, reason, true, e.run_key ?? undefined))) return;
    await this.advance();
  }

  /**
   * A stuck check (MergeCheckTimedOut, emitted when the check started): an entry still checking under `run_key`
   * leaves, and the queue moves on. A late result of that run then changes nothing.
   */
  async timedOut(entry_id: string, run_key: string): Promise<void> {
    const e = await this.store().entry(entry_id);
    if (!e || e.state !== "checking" || e.run_key !== run_key) return;
    await this.red(e, "its merge check did not finish in time; run `factory merge` again");
  }

  /**
   * The entry leaves (removed, with the reason posted when `reply`) and every entry checked with it ahead is
   * rebuilt. With `run_key`, only while that check is still the entry's.
   */
  private async leave(e: MergeQueueEntry, reason: string, reply: boolean, run_key?: string, rebuild = true): Promise<boolean> {
    if (!(await this.store().move(e.entry_id, e.state, "removed", { reason: reason.slice(0, 1000) }, run_key))) return false;
    this.c.k.d.log.info("merge queue entry removed", { work_item_id: e.work_item_id, entry_id: e.entry_id });
    // A batch member that left was not merged in the others' check, so nothing behind it is rebuilt.
    if (rebuild) await this.rebuild(e);
    if (reply) await this.c.unit("local-merge").refused(e.work_item_id as WorkItemId, e.entered_by, e.merge_key, reason);
    return true;
  }

  /** On the controller's tick: the queue moves on after a restart or a removal another replica made. */
  async queueStep(): Promise<void> {
    await this.advance();
  }

  /**
   * A merge that did not apply: an item at merge_queued goes back to merge_pending with the refusal
   * (`merge_returned`), unless its entry is still live (a refusal of a second merge while the first runs).
   */
  async returned(id: WorkItemId, refusal: string): Promise<void> {
    if ((await this.entries(id)).some((e) => LIVE_ENTRY_STATES.includes(e.state))) return;
    await this.c.unit("commands").mergeReturned(id, refusal);
  }

  /** Every entry of the item, oldest first (tests and the status page). */
  entries(id: WorkItemId): Promise<MergeQueueEntry[]> {
    return this.store().ofItem(id);
  }
}


declare module "../../router/unit.js" {
  interface UnitOperations {
    "merge-queue": MergeQueueUnit;
  }
}

export default controllerUnit({
  name: "merge-queue",
  create: (c: Ctx) => new MergeQueueUnit(c),
  steps: [
    { name: "merge queue", every: "tick", order: 95, run: (u) => u.queueStep() },
  ],
  messages: {
    [MERGE_CHECK_TIMED_OUT]: (u, m) => u.timedOut(String(m.payload.entry_id), String(m.payload.run_key)),
  },
});
