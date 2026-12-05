// The forge's PR events: merged or closed, opened (adopt, record a pushed head), unmergeable (an update run), and
// a person's PR merge from the Merge button (an outbound `merge_pr` action). Moved out of the legacy controller (RFC 0015 M5); its I/O is still inline (unit-purity ratchet).

import { prNumber } from "../../../shared/change-ref.js";
import { errorText } from "../../../core/log.js";
import { SKIP_LABEL, floorTier, workItemIdFromBranch } from "../../../shared/policy.js";
import { type Actor, type SourceRef, type StateChangeDetail, type UnreviewedMergeId, type UserId, type WorkItem, type WorkItemId } from "../../../shared/types.js";
import type { ForgeEvent } from "../../../interfaces/forge.js";
import { prMergeOutcome, type ActionRow } from "../../../outbound/index.js";
import { SYSTEM, updateKey, awaitingMerge } from "../support.js";
import type { ControllerEvent, Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

type PrOpenEvent = Extract<ForgeEvent, { kind: "change_open" }>;
type PrFinishedEvent = Extract<ForgeEvent, { kind: "change_merged" | "change_closed" }>;
/** The actor of a person's push whose commit author does not resolve to a user (design 2026-11-01). */
const PR_SYNC: Actor = { kind: "system", id: "system:pr-sync" };
/** A sender's identity on a source (provider and subject), resolved to a user by the auth unit. */
type Identity = Extract<ControllerEvent, { kind: "spec_approved" }>["approver"];
/** Unreviewed merges given a title per pass (fillMergeTitles), so a backlog costs at most this many forge reads a poll. */
export const TITLE_FILLS = 20;
/** How long a merge that got no title (a deleted PR, a failed read) is left alone by this process. */
export const MISS_RETRY_MS = 24 * 60 * 60 * 1000;

/** The forge's PR events: merged or closed, opened (adopt, record a pushed head), unmergeable (an update run). */
export class PrEventsUnit {
  constructor(private readonly c: Ctx) {}

  /**
   * One update run per (item, PR, head sha, base sha), from the forge's unmergeable flag or the local merge check
   * (design §5): both use this key, so either path finding the same conflict first enqueues the only run. None
   * while another update of this item is still in flight; the event repeats on every poll, so a skipped one
   * comes back.
   */
  async startUpdate(id: WorkItemId, change_ref: string, head_sha: string, base_sha: string): Promise<void> {
    const key = updateKey(id, change_ref, head_sha, base_sha);
    await this.c.unit("transitions").decide(id, async (it) => {
      if (!awaitingMerge(it) || it.change_ref !== change_ref) return null;
      const updates = (await this.c.k.d.store.listRuns(it.id)).filter((r) => r.kind === "update");
      if (updates.some((r) => r.idempotency_key === key || r.acknowledged_at === null)) return null;
      return { patch: {}, actor: SYSTEM, reason: "update_started", enqueue: { kind: "update", idempotency_key: key } };
    });
  }

  /**
   * A merged or closed PR (design 2026-11-01). A factory branch maps to its item, any other PR to its adopted
   * item by number; either closes the same way (a merge: CLOSED / completed, the merger as approver of record).
   * A merge with no item (skipped, never adopted, a fork, merged before a poll) writes one unreviewed merge.
   */
  async prFinished(e: PrFinishedEvent): Promise<void> {
    const item = await this.itemOfFinishedPr(e);
    if (e.kind === "change_merged") await this.c.unit("local-merge").pullBase(e.merge_sha, item?.id ?? null);
    if (!item) {
      if (e.kind === "change_merged") await this.recordUnreviewedMerge(e);
      return;
    }
    // The human who merged is the approver of record (design §8). The forge already enforced their permission.
    const merger = e.kind === "change_merged" && e.merger ? await this.c.k.d.auth.resolve(e.merger) : null;
    const actor: Actor = merger ? { kind: "user", id: merger.user_id } : { kind: "system", id: "system:post-merge" };
    if (e.kind === "change_merged") await this.mergeVerdict(item, e, merger ? actor : null);
    await this.c.unit("transitions").decide(item.id, (it) => {
      if (it.stage === "CLOSED" || it.change_ref !== e.change_ref) return null;
      return e.kind === "change_merged"
        ? {
            patch: { stage: "CLOSED", close_reason: "completed", merge_sha: e.merge_sha, blocked_on: "none", blocked_reason: null },
            actor,
            reason: "pr_merged",
          }
        : {
            patch: { stage: "CLOSED", close_reason: "rejected", blocked_on: "none", blocked_reason: null },
            actor: { kind: "system", id: "system:post-merge" },
            reason: "pr_closed_unmerged",
          };
    });
    // Items waiting on this one move now, with no other action (design §5, 2026-11-03).
    await this.c.k.guard("dependents", () => this.c.unit("coordination").releaseDependents(item.source.id));
  }

  /**
   * The PR merge (design §9, the Merge button): an app `merge` request on an item with a PR, or a merge command row
   * (`/merge` comment, `factory merge`) on a non-local item, whose sender `who` is an external identity resolved here
   * (design 04-gate-commands, 2026-11-18). Authorized for `approve_merge`, as the local merge is; refused before anything is stored for an item not
   * waiting for a merge, with no forge selected or with no recorded head. Otherwise one `merge_pr` action, keyed by
   * the request, asks outbound to merge the PR with a merge commit only at the head the review passed
   * (`last_head_sha`), so a moved head is refused by the forge and nothing moves; its result comes back as
   * `prMergeDelivered`. Returns the refusal (the caller posts it), or null when the merge is requested.
   */
  async requestPrMerge(id: WorkItemId, who: { user_id: UserId } | Identity, key: string, detail: Record<string, unknown>): Promise<string | null> {
    const item = await this.c.k.reader.getWorkItem(id);
    if (!item) return "the work item was not found";
    const auth = this.c.unit("auth");
    const principal = "user_id" in who ? await auth.allowed({ user_id: who.user_id }, "approve_merge", item.id) : await auth.authorize(who, "approve_merge", item.id);
    if ("refuse" in principal) return principal.refuse;
    // The merge gate (core request-transition, through the commands unit): waiting for its merge, a PR, a forge, a reviewed head.
    const forge = this.c.k.forge;
    const refusal = this.c.unit("commands").merge.prRefusal(item, !!forge);
    const [pr, head] = [prNumber(item), item.last_head_sha];
    if (refusal !== null || !forge || pr === null || head === null) return refusal ?? "the PR cannot be merged";
    await this.c.k.commit({ writes: [{ kind: "intent", action: {
      action: "merge_pr", target: forge.prRef(pr), work_item_id: item.id, key: `merge_pr:${item.id}:${key}`,
      args: { pr, head_sha: head, change_ref: item.change_ref, by: principal.user_id, reply_key: key, detail: JSON.stringify(detail) },
    } }] });
    return null;
  }

  /**
   * A merge command row on a non-local item (design 04-gate-commands, 2026-11-18): a `/merge` comment or `factory merge
   * <id>`. It ends in the PR merge (requestPrMerge: approve_merge, the merge gate, one `merge_pr` action keyed on the
   * row) or one refusal posted on `target` under `factory:refused:<row key>`, the marker a later forge refusal uses too.
   */
  async mergeCommand(item: WorkItem, who: Identity, key: string, target: SourceRef): Promise<void> {
    const refusal = await this.requestPrMerge(item.id, who, key, { command_key: key });
    if (refusal === null) return;
    this.c.k.d.log.info("command refused", { work_item_id: item.id, command: "merge", reason: refusal.slice(0, 300) });
    await this.c.unit("outbox").post(item, target, `\`/merge\` was not applied: ${refusal}.`, `<!-- factory:refused:${key} -->`);
  }

  /**
   * A `/merge` comment row from the forge's poll (key `github:<comment id>`): its item is the one whose PR has the
   * row's change ref (`pr`, read by the poll for a comment on a PR's conversation), whatever its source, else the
   * issue's. A matched item gets mergeCommand's outcome; an unmatched comment one reply on its own conversation
   * under `factory:refused:<row key>` (design 04-gate-commands, 2026-11-18). Either way the comment gets 👀.
   */
  async mergeComment(key: string, who: Identity, source: SourceRef, pr: unknown): Promise<void> {
    const ref = (pr as { change_ref?: unknown } | undefined)?.change_ref;
    const byPr = typeof ref === "string" ? await this.c.k.reader.getWorkItemByPr(this.c.k.project(), ref) : null;
    const item = byPr !== null && byPr.change_ref === ref ? byPr : await this.c.k.reader.getWorkItemBySource(source.type, source.id);
    if (item) await this.mergeCommand(item, who, key, source);
    else await this.c.unit("outbox").postWithoutItem(source, "`/merge` was not applied: no work item matches this comment.", `<!-- factory:refused:${key} -->`);
    await this.c.unit("outbox").markSeen(source, key.slice(key.indexOf(":") + 1));
  }

  /**
   * A delivered `merge_pr` action (from the outbox unit). A merge closes the item (completed, the forge's merge sha)
   * with the person who pressed Merge as the approver of record (the forge's merger is the token account), posts
   * one reply and releases the items waiting on it; a PR the forge had already merged closes it the same way. A
   * refusal, or a merge outbound gave up on, is posted once under the request's refusal marker. Safe to run again:
   * the close is conditional and the replies keyed.
   */
  async prMergeDelivered(row: ActionRow): Promise<void> {
    const item = row.work_item_id ? await this.c.k.reader.getWorkItem(row.work_item_id as WorkItemId) : null;
    if (!item) return;
    const a = row.args;
    const key = String(a.reply_key);
    const pr = Number(a.pr);
    const r = row.outcome === "sent" ? prMergeOutcome(row) : null;
    if (r === null || !r.merged) {
      const why = r === null ? `the forge could not be reached to merge PR #${pr}, so nothing moved; press Merge again` : r.refused;
      this.c.k.d.log.info("app command refused", { work_item_id: item.id, command: "merge", reason: why.slice(0, 300) });
      await this.c.unit("outbox").post(item, item.source, `\`merge\` was not applied: ${why}.`, `<!-- factory:refused:${key} -->`);
      return;
    }
    const change_ref = String(a.change_ref);
    await this.c.unit("local-merge").pullBase(r.sha, item.id);
    const actor: Actor = { kind: "user", id: String(a.by) as UserId };
    await this.mergeVerdict(item, { change_ref, merge_sha: r.sha }, actor);
    await this.c.unit("transitions").decide(item.id, (it) => (it.stage === "CLOSED" || it.change_ref !== change_ref
      ? null
      : {
          patch: { stage: "CLOSED", close_reason: "completed", merge_sha: r.sha, blocked_on: "none", blocked_reason: null },
          actor,
          reason: "pr_merged",
          detail: { ...(JSON.parse(String(a.detail)) as StateChangeDetail), head_sha: String(a.head_sha), ...(r.already ? { already_merged: true } : {}) },
        }));
    const closed = await this.c.k.reader.getWorkItem(item.id);
    if (closed?.stage !== "CLOSED" || closed.merge_sha !== r.sha) return;
    this.c.k.d.log.info("PR merged", { work_item_id: item.id, change_ref, merge_sha: r.sha, user_id: actor.id });
    const head = String(a.head_sha).slice(0, 12);
    await this.c.unit("outbox").post(item, item.source, `Merged PR #${pr} at its reviewed head \`${head}\` as \`${r.sha.slice(0, 12)}\` (a merge commit). The item is closed.`, `<!-- factory:pr-merged:${key} -->`);
    await this.c.k.guard("dependents", () => this.c.unit("coordination").releaseDependents(item.source.id));
  }

  /**
   * A closed item's plain tasks, those `task build` linked to it (design 02-tasks), are done. The store's close transition
   * already completes them in the item's own transaction, whatever the close; the local merge still calls this after its
   * close, which then finds none open. Conditional in the store, so a repeat closes nothing more.
   */
  async closeLinkedTasks(id: WorkItemId): Promise<void> {
    await this.c.k.d.store.closeLinkedTasks(id);
  }

  /**
   * The implicit verdict of a merged factory PR (design §4): one `accept`, severity `none`, for the merged head,
   * when no person pushed to it. Stored before the merge closes the item, so a crash between the two leaves the
   * item open and the next delivery merges it; a delivery after the merge records nothing more. None when the
   * merger does not resolve to a user.
   */
  async mergeVerdict(it: WorkItem, e: { change_ref: string; merge_sha: string }, merger: Actor | null): Promise<void> {
    if (it.origin !== "factory" || it.stage === "CLOSED" || it.change_ref !== e.change_ref) return;
    const id = it.id;
    const log = { work_item_id: id, change_ref: e.change_ref };
    if (!merger) {
      this.c.k.d.log.warn("no implicit verdict: the merger does not resolve to a user", log);
      return;
    }
    if ((await this.c.k.d.store.listRuns(id)).some((r) => r.kind === "manual")) {
      this.c.k.d.log.info("no implicit accept: a person pushed to the PR", log);
      return;
    }
    await this.c.unit("verdicts").recordImplicitVerdict(id, {
      verdict: "accept", severity: "none", reason: "merged with no commits by people", key: `implicit:merged:${id}:${e.merge_sha}`,
      actor: merger, pr_head: it.last_head_sha,
    });
  }

  /** A factory branch's item (the decide checks its PR number), else the adopted item with this PR number. Forks have none. */
  async itemOfFinishedPr(e: PrFinishedEvent): Promise<WorkItem | null> {
    if (e.fork) return null;
    const id = workItemIdFromBranch(e.head_branch, this.c.k.cfg.branch_prefix);
    if (id) return this.c.k.d.store.getWorkItem(id as WorkItemId);
    const it = await this.c.k.d.store.getWorkItemByPr(this.c.k.project(), e.change_ref);
    return it?.origin === "adopted" ? it : null;
  }

  /** One row per merged PR with no item; the merger by user ID, null when the forge names none or it does not resolve. */
  async recordUnreviewedMerge(e: Extract<PrFinishedEvent, { kind: "change_merged" }>): Promise<void> {
    const merger = e.merger ? await this.c.k.d.auth.resolve(e.merger) : null;
    const { created } = await this.c.k.d.store.recordUnreviewedMerge({
      project: this.c.k.project(),
      change_ref: e.change_ref,
      merge_sha: e.merge_sha,
      merger_id: merger?.user_id ?? null,
      title: e.title ?? null,
    });
    if (created) {
      this.c.k.d.log.warn("unreviewed merge", { change_ref: e.change_ref, merge_sha: e.merge_sha, user_id: merger?.user_id ?? null, fork: e.fork ?? false });
    }
  }

  /** Unreviewed merges that got no title, with when they may be asked about again: a cache of this process only. */
  private readonly titleMisses = new Map<UnreviewedMergeId, number>();

  /**
   * The title backfill of unreviewed merges recorded with none (design 09-dashboard-tasks-needs, 2026-11-26), the
   * "merge titles" step of each poll interval: at most TITLE_FILLS of this project's untitled rows, newest first, take
   * the title of the work item with their change_ref, else one read of the PR's title when the selected forge has one
   * (GitHub; not with no forge or the local forge). A row that gets neither is left alone for MISS_RETRY_MS; a failed
   * read also ends the pass, so a rate limit costs one read. The page never waits on this: it shows what is stored.
   */
  async fillMergeTitles(): Promise<void> {
    const { d, forge } = this.c.k;
    const project = this.c.k.project();
    const now = this.c.k.nowMs();
    for (const [id, until] of this.titleMisses) if (until <= now) this.titleMisses.delete(id);
    const rows = await d.store.listUntitledUnreviewedMerges(project, TITLE_FILLS + this.titleMisses.size);
    for (const m of rows.filter((r) => !this.titleMisses.has(r.id)).slice(0, TITLE_FILLS)) {
      let title = (await d.store.getWorkItemByPr(project, m.change_ref))?.title || null;
      const pr = prNumber(m);
      let failed = false;
      if (!title && forge?.prTitle && pr !== null) {
        title = await forge.prTitle(pr).catch((err: unknown) => {
          d.log.warn("merged PR title not read", { change_ref: m.change_ref, error: errorText(err) });
          failed = true;
          return null;
        });
      }
      if (title) await d.store.setUnreviewedMergeTitle(m.id, title);
      else this.titleMisses.set(m.id, now + MISS_RETRY_MS);
      if (failed) return;
    }
  }

  /**
   * An open PR (design 2026-11-01). A factory PR or an adopted one: its head is compared with the recorded
   * head. Any other PR is adopted, unless a user with write permission put `factory: skip` on it.
   */
  async prOpen(e: PrOpenEvent): Promise<void> {
    const id = workItemIdFromBranch(e.head_branch, this.c.k.cfg.branch_prefix);
    if (id) {
      const it = await this.c.k.d.store.getWorkItem(id as WorkItemId);
      if (it && it.change_ref === e.change_ref) await this.recordHead(it, e);
      return;
    }
    const known = await this.c.k.d.store.getWorkItemBySource(e.source.type, e.source.id);
    if (known) return this.recordHead(known, e);
    await this.adopt(e);
  }

  /**
   * Adoption: one item at REVIEW whose source is the PR, requested by its author, with the PR's files as
   * allowed_paths (so the floor tiers apply) and one review run, in one store transaction. The skip label is
   * checked here only; once adopted, a label changes nothing. The files are read only for a PR the store does
   * not know yet.
   */
  async adopt(e: PrOpenEvent): Promise<void> {
    const pr = prNumber(e);
    const log = { change_ref: e.change_ref };
    const author = e.author ? await this.c.k.d.auth.resolve(e.author) : null;
    if (!author) {
      this.c.k.d.log.warn("PR not adopted: its author does not resolve to a user", log);
      return;
    }
    const forge = this.c.k.forge;
    if (e.labels.includes(SKIP_LABEL)) {
      const adder = forge && pr !== null ? await forge.labelAddedBy(pr, SKIP_LABEL) : null;
      const who = adder ? await this.c.unit("auth").authorize(adder, "approve_spec", e.source.id) : null;
      if (who && !("refuse" in who)) {
        this.c.k.d.log.info("PR skipped: factory: skip label", { ...log, user_id: who.user_id });
        return;
      }
      this.c.k.d.log.warn("factory: skip label ignored: not added by a user with write permission; PR adopted", log);
    }
    const files = forge && pr !== null ? await forge.prFiles(pr) : [];
    const { item, created } = await this.c.k.d.store.createWorkItem(
      {
        source: e.source,
        title: e.title,
        requester_id: author.user_id,
        project: this.c.k.project(),
        problem: `${e.title}\n\n${e.body}`.trim(),
        resources: [e.source.link],
        adopted: {
          change_ref: e.change_ref,
          head_branch: e.head_branch,
          head_sha: e.head_sha,
          allowed_paths: files,
          tier: floorTier(files, this.c.k.settings(this.c.k.project()).floors),
        },
      },
      { kind: "user", id: author.user_id },
      { enqueue: { kind: "review", idempotency_key: `${e.source.type}:${e.source.id}:adopt:review`, input: await this.c.unit("checks-gate").reviewInput(pr, null) } },
    );
    if (!created) return;
    this.c.k.d.log.info("PR adopted", { ...log, work_item_id: item.id });
    await this.c.unit("outbox").showStatus(item);
  }

  /**
   * A head the factory did not record, on an open factory or adopted PR: one `manual` run with the pusher and
   * the range, changing no stage or blocked field (design 2026-11-01). Nothing is re-queued. While a run of the
   * item is running it may be pushing, and it records its own head; the PR is looked at again on a later poll.
   * An item with no recorded head (from before this) only takes the current head as its baseline.
   */
  async recordHead(it: WorkItem, e: PrOpenEvent): Promise<void> {
    if (it.stage === "CLOSED" || it.last_head_sha === e.head_sha) return;
    if ((await this.c.k.d.store.listRuns(it.id)).some((r) => r.status === "running")) return;
    if (it.last_head_sha === null) {
      await this.c.k.d.store.recordPrHead({ id: it.id, expected_head: null, head_sha: e.head_sha, manual: null });
      return;
    }
    const actor = await this.pusher(it.id, e.head_sha);
    const r = await this.c.k.d.store.recordPrHead({
      id: it.id,
      expected_head: it.last_head_sha,
      head_sha: e.head_sha,
      manual: { actor, change_ref: e.change_ref },
    });
    if (r.ok && r.run) {
      this.c.k.d.log.info("manual push recorded", { work_item_id: it.id, run_id: r.run.id, change_ref: e.change_ref, actor: actor.id });
      if (it.origin === "factory") await this.pushVerdict(it.id, it.last_head_sha, e.head_sha, actor);
    }
  }

  /** A person's push to a factory PR (design §4): one implicit `changes` for the new head, naming its commit count. */
  async pushVerdict(id: WorkItemId, from_sha: string, to_sha: string, actor: Actor): Promise<void> {
    let count: number | null = null;
    try {
      count = this.c.k.forge ? await this.c.k.forge.commitsBetween(from_sha, to_sha) : null;
    } catch (err) {
      this.c.k.d.log.warn("commit count not read; the verdict says it is unknown", { work_item_id: id, error: errorText(err) });
    }
    const reason =
      count === null
        ? "a person pushed to the PR; the commit count is unknown"
        : `a person pushed ${count} commit${count === 1 ? "" : "s"} to the PR`;
    await this.c.unit("verdicts").recordImplicitVerdict(id, {
      verdict: "changes", severity: "minor", reason, key: `implicit:pushed:${id}:${to_sha}`, actor, pr_head: to_sha,
    });
  }

  /** The pushed head commit's author as a user: the forge does not name who pushed. Else system:pr-sync. */
  async pusher(id: WorkItemId, sha: string): Promise<Actor> {
    const author = this.c.k.forge ? await this.c.k.forge.commitAuthor(sha) : null;
    const principal = author ? await this.c.k.d.auth.resolve(author) : null;
    if (principal) return { kind: "user", id: principal.user_id };
    this.c.k.d.log.warn("pusher did not resolve to a user; recorded as system:pr-sync", { work_item_id: id, head_sha: sha });
    return PR_SYNC;
  }

  /** The forge found a factory PR that no longer merges: its update run (startUpdate). */
  async unmergeable(e: Extract<ForgeEvent, { kind: "change_unmergeable" }>): Promise<void> {
    const id = workItemIdFromBranch(e.head_branch, this.c.k.cfg.branch_prefix);
    if (!id) return;
    await this.startUpdate(id as WorkItemId, e.change_ref, e.head_sha, e.base_sha);
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "pr-events": PrEventsUnit;
  }
}

export default controllerUnit({
  name: "pr-events",
  create: (c: Ctx) => new PrEventsUnit(c),
  events: {
    change_merged: (u, e) => u.prFinished(e),
    change_closed: (u, e) => u.prFinished(e),
    change_open: (u, e) => u.prOpen(e),
    change_unmergeable: (u, e) => u.unmergeable(e),
  },
  steps: [{ name: "merge titles", every: "poll", order: 35, run: (u) => u.fillMergeTitles() }],
});
