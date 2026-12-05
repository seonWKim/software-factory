// Verdicts: a person's verdict, implicit verdicts (merges, pushes, reverts) and fix-forward links.
// Moved out of the legacy controller (RFC 0015 M5); it reads through the kernel's reader and writes through the kernel.

import { prNumber } from "../../../shared/change-ref.js";
import { LOCAL_SOURCE } from "../../../shared/local-commands.js";
import { workItemIdFromBranch } from "../../../shared/policy.js";
import { type Actor, type StateChangeDetail, type VerdictKind, type VerdictSeverity, type VerdictTarget, type WorkItem, type WorkItemId } from "../../../shared/types.js";
import { parseVerdict, verdictRefusal } from "../../../shared/verdict.js";
import { type ParsedVerdict } from "../../../shared/types.js";
import type { Principal } from "../../../shared/auth-provider.js";
import type { SourceEvent } from "../../../shared/source-adapter.js";
import { MAX_CONFLICT_RETRIES } from "../support.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

type BaseCommitEvent = Extract<SourceEvent, { kind: "base_commit" }>;
/** A `/verdict` comment. */
type VerdictEvent = Extract<SourceEvent, { kind: "verdict_submitted"; args: string }>;
/** A 👍 or 👎 on a factory message (issue #524). */
type ReactionEvent = Extract<SourceEvent, { kind: "verdict_submitted"; reaction: string }>;
/**
 * The one reply a 👎 gets (design §4, issue #524): fixed text that quotes nothing the person wrote. Their `/verdict
 * changes` reply is what stores the verdict; a 👎 with no reply stores nothing.
 */
export const SEVERITY_FOLLOW_UP =
  "Thanks for the 👎. To record it as a verdict, reply `/verdict changes <severity> <reason>`, with severity one of " +
  "`none`, `minor`, `major` or `critical`. Nothing is stored until you reply.";
/** Records reverts and fix-forwards (design §6). */
const LINKS: Actor = { kind: "system", id: "system:links" };
/** What an implicit verdict says (design §4): its kind and severity, its reason and its event key. */
interface ImplicitVerdict {
  verdict: VerdictKind;
  severity: VerdictSeverity;
  reason: string;
  /** Unique per event: kept as the verdict's comment_id, so a redelivered event records nothing. */
  key: string;
  actor: Actor;
  pr_head: string | null;
}

/** Verdicts: a person's verdict, implicit verdicts (merges, pushes, reverts) and fix-forward links. */
export class VerdictsUnit {
  constructor(private readonly c: Ctx) {}

  /**
   * Stores one implicit verdict (design §4), retrying on version conflicts. Changes no field but the version; a
   * verdict already stored for the key or the PR head is a no-op.
   */
  async recordImplicitVerdict(id: WorkItemId, v: ImplicitVerdict): Promise<void> {
    for (let i = 0; i < MAX_CONFLICT_RETRIES; i++) {
      const it = await this.c.k.reader.getWorkItem(id);
      if (!it) return;
      const r = await this.c.k.commitItem([], { kind: "verdict", input: {
        id, expected_version: it.version, actor: v.actor, verdict: v.verdict, severity: v.severity, reason: v.reason,
        comment_id: v.key, target: "pr", implicit: true, pr_head: v.pr_head,
      } });
      if (r.ok) {
        this.c.k.d.log.info("implicit verdict recorded", { work_item_id: id, verdict: v.verdict, version: r.item.version });
        return;
      }
      if (r.reason !== "version_conflict") return;
    }
    this.c.k.d.log.warn("implicit verdict gave up after conflicts", { work_item_id: id });
  }

  /**
   * A `/verdict` on a work item's issue or PR (design §4): stores one verdict and changes no field but the
   * version. Like the other commands: 👀 on the comment, and a refusal gets one reply on the issue keyed on
   * the comment id. A comment already stored is a silent no-op, so a redelivery never replies.
   */
  async handleVerdict(e: VerdictEvent): Promise<void> {
    const item = await this.verdictItem(e);
    if (!item) return;
    const principal = await this.c.unit("auth").authorize(e.approver, "record_verdict", item.id);
    const refusal = "refuse" in principal ? principal.refuse : await this.verdictFrom(item.id, { comment_id: e.comment_id, target: e.target.kind }, principal, e.args);
    await this.c.unit("outbox").markSeen(item.source, e.comment_id);
    if (refusal === null) return;
    // A refused comment that was stored before (e.g. a since-revoked permission) is not answered either.
    if ((await this.c.k.reader.listVerdicts(item.id)).some((v) => v.comment_id === e.comment_id)) return;
    this.c.k.d.log.info("command refused", { work_item_id: item.id, command: e.kind, reason: refusal });
    await this.c.unit("outbox").post(
      item,
      item.source,
      `\`/verdict\` was not applied: ${refusal}.`,
      `<!-- factory:refused:${e.comment_id} -->`,
    );
  }

  /**
   * A 👍 or 👎 by a person on a factory message (design §4, issue #524), mapped by the source (reactionVerdict). Only a linked
   * user with `record_verdict` counts; anyone else gets nothing stored and no reply. 👍 stores `accept`/`none` through
   * recordVerdict under the reaction's key; 👎 gets one follow-up asking for the severity, keyed on the reaction, on
   * the PR or in the item's thread (the person's `/verdict changes` reply stores the verdict). An item that takes no
   * verdict now (closed unmerged, no PR) gets nothing either. No 👀: the reaction is the person's own mark.
   */
  async handleReaction(e: ReactionEvent): Promise<void> {
    const item = e.target.kind === "issue"
      ? await this.c.k.reader.getWorkItemBySource(e.target.source.type, e.target.source.id)
      : await this.c.k.reader.getWorkItemByPr(this.c.k.project(), e.target.change_ref);
    if (!item) return;
    const principal = await this.c.unit("auth").authorize(e.approver, "record_verdict", item.id);
    if ("refuse" in principal) {
      this.c.k.d.log.info("reaction ignored", { work_item_id: item.id, reason: principal.refuse });
      return;
    }
    if (e.verdict !== null) {
      const refusal = await this.recordVerdict(item.id, { comment_id: e.comment_id, target: e.target.kind }, principal, e.verdict);
      if (refusal !== null) this.c.k.d.log.info("reaction verdict not stored", { work_item_id: item.id, reason: refusal });
      return;
    }
    const closed = noVerdictReason(item);
    if (closed !== null) {
      this.c.k.d.log.info("reaction follow-up not posted", { work_item_id: item.id, reason: closed });
      return;
    }
    const key = `severity-${e.comment_id}`;
    if (e.target.kind === "pr") await this.c.unit("outbox").prComment(item, key, SEVERITY_FOLLOW_UP);
    else await this.c.unit("outbox").comment(item, key, SEVERITY_FOLLOW_UP);
  }

  /** The work item a verdict names: by issue, or by the PR's head branch when that PR is the item's. */
  async verdictItem(e: VerdictEvent): Promise<WorkItem | null> {
    if (e.target.kind === "issue") return this.c.k.reader.getWorkItemBySource(e.target.source.type, e.target.source.id);
    const id = workItemIdFromBranch(e.target.head_branch, this.c.k.cfg.branch_prefix);
    const item = id ? await this.c.k.reader.getWorkItem(id as WorkItemId) : null;
    return item && (item.change_ref === null || item.change_ref === e.target.change_ref) ? item : null;
  }

  /** `/verdict <args>` parsed, then stored (recordVerdict); a malformed one is refused with the usage line. */
  async verdictFrom(id: WorkItemId, key: { comment_id: string; target: VerdictTarget }, principal: Principal, args: string): Promise<string | null> {
    const parsed = parseVerdict(args);
    return parsed.ok ? this.recordVerdict(id, key, principal, parsed.value) : parsed.refuse;
  }

  /**
   * Re-read → check → recordVerdict, retrying on version conflicts. `key`: the comment id (an app request's
   * `app-<seq>`) and where the verdict was written. Returns the refusal reason, else null.
   */
  async recordVerdict(
    id: WorkItemId,
    key: { comment_id: string; target: VerdictTarget },
    principal: Principal,
    v: ParsedVerdict,
  ): Promise<string | null> {
    for (let i = 0; i < MAX_CONFLICT_RETRIES; i++) {
      const it = await this.c.k.reader.getWorkItem(id);
      if (!it) return null;
      if ((await this.c.k.reader.listVerdicts(id)).some((x) => x.comment_id === key.comment_id)) return null;
      const closed = noVerdictReason(it);
      if (closed !== null) return closed;
      const r = await this.c.k.commitItem([], { kind: "verdict", input: {
        id,
        expected_version: it.version,
        actor: { kind: "user", id: principal.user_id },
        ...v,
        comment_id: key.comment_id,
        target: key.target,
        implicit: false,
        // Replaces the implicit verdict on the same head, if any; an item with no PR has no PR head.
        pr_head: it.change_ref === null ? null : it.last_head_sha,
      } });
      if (r.ok) {
        this.c.k.d.log.info("verdict recorded", { work_item_id: id, verdict: v.verdict, severity: v.severity, version: r.item.version });
        // A `changes` verdict is the owner's pushback, captured in their ledger (issue #570), and on a UI item as a design learning.
        if (v.verdict === "changes") await this.c.unit("outbox").captureTacit(r.item, key.comment_id, v.reason ?? "");
        if (v.verdict === "changes") await this.c.unit("improve").captureCorrection(r.item, "verdict", key.comment_id, v.reason ?? "");
        return null;
      }
      if (r.reason !== "version_conflict") return null;
    }
    this.c.k.d.log.warn("verdict gave up after conflicts", { work_item_id: id });
    return null;
  }

  /**
   * A base-branch commit that reverts a factory merge: one `reverted` row on each original item it names,
   * by merge sha (`This reverts commit <sha>`) or by change ref (a `Revert ...` subject, in the forge's form). A ref
   * no item has that is a `<branch_prefix>wi_<id>` branch names the local item with that ID (a local item has no
   * change ref). The row changes no field. Dedupe key: (item, reason, reverting commit), checked inside decide so a conflict re-reads.
   */
  async recordReverts(e: BaseCommitEvent): Promise<void> {
    // Change refs are read only through the kernel's link reader; with none, no commit names a change.
    const links = this.c.k.links?.parseLinks(e.message);
    if (!links) return;
    const project = this.c.k.project();
    const targets = new Set<WorkItemId>();
    for (const sha of links.reverted_shas) {
      const it = await this.c.k.reader.getWorkItemByMergeSha(project, sha);
      if (it) targets.add(it.id);
    }
    for (const ref of links.reverted_refs) {
      const it = (await this.c.k.reader.getWorkItemByPr(project, ref)) ?? (await this.itemOfBranch(project, ref));
      if (it) targets.add(it.id);
    }
    const detail = { reverting_commit: e.sha, reverting_pr: refDetail(links.reverting_ref) };
    for (const id of targets) {
      await this.c.unit("transitions").decide(id, async (it) =>
        (await this.hasDetail(it.id, "reverted", "reverting_commit", e.sha))
          ? null
          : { patch: {}, actor: LINKS, reason: "reverted", detail },
      );
      // A merged factory PR also gets one implicit `reverted` verdict per reverting commit (design §4).
      const it = await this.c.k.reader.getWorkItem(id);
      if (it?.origin !== "factory" || it.close_reason !== "completed" || it.merge_sha === null) continue;
      await this.recordImplicitVerdict(id, {
        verdict: "reverted", severity: "major", reason: `reverted by commit ${e.sha}`, key: `implicit:reverted:${id}:${e.sha}`,
        actor: LINKS, pr_head: null,
      });
    }
  }

  /** The item in `project` that a `<branch_prefix>wi_<id>` branch names, by its full or short ID; else null. */
  private async itemOfBranch(project: string, branch: string): Promise<WorkItem | null> {
    const id = workItemIdFromBranch(branch, this.c.k.cfg.branch_prefix);
    return id !== null && isWorkItemIdText(id) ? this.itemById(project, id) : null;
  }

  /** The item in `project` with this ID, or the one item whose ID starts with it (a short ID); null when none or several. */
  private async itemById(project: string, id: string): Promise<WorkItem | null> {
    const ids = await this.c.k.reader.findWorkItemIds(id);
    const exact = ids.find((x) => x === id);
    const one = exact ?? (ids.length === 1 ? ids[0]! : null);
    const it = one === null ? null : await this.c.k.reader.getWorkItem(one);
    return it?.project === project ? it : null;
  }

  /**
   * A new item that says `Fixes <ref>` or `Follow-up to <ref>`, where ref is a factory change (in the forge's form):
   * the first such change links. A numbered one becomes its `fixes_pr`, and the item with that change gets one
   * `fixed_forward` row. Refs that are not factory changes are ignored. Failing those, the first item named by ID
   * (`since wi_<id>`, `Fixes wi_<id>`, `regression from wi_<id>`, full or short ID) gets the `fixed_forward` row; an
   * item ID sets no `fixes_pr`. Every step is a no-op when already done.
   */
  async linkFixForward(id: WorkItemId, text: string): Promise<void> {
    const project = this.c.k.project();
    if (await this.linkedByRef(id, project, text)) return;
    for (const named of fixWorkItemIds(text)) {
      const original = await this.itemById(project, named);
      if (!original || original.id === id) continue;
      await this.recordFixedForward(original.id, id);
      return;
    }
  }

  /** The change-ref form of linkFixForward: whether a factory change was named (linked now or before). */
  private async linkedByRef(id: WorkItemId, project: string, text: string): Promise<boolean> {
    for (const ref of this.c.k.links?.parseLinks(text).fix_refs ?? []) {
      const original = await this.c.k.reader.getWorkItemByPr(project, ref);
      if (!original || original.id === id) continue;
      const n = prNumber({ change_ref: ref });
      if (n !== null) {
        await this.c.unit("transitions").decide(id, (it) =>
          it.fixes_pr !== null
            ? null
            : { patch: { fixes_pr: n }, actor: LINKS, reason: "fixes_pr_linked", detail: { original_work_item_id: original.id } },
        );
        // An earlier delivery may have linked another change first; record the forward link only for the one kept.
        if ((await this.c.k.reader.getWorkItem(id))?.fixes_pr !== n) return true;
      }
      await this.recordFixedForward(original.id, id);
      return true;
    }
    return false;
  }

  /** One `fixed_forward` row on `original` naming the fix item; none when it already has one. */
  private async recordFixedForward(original: WorkItemId, fix: WorkItemId): Promise<void> {
    await this.c.unit("transitions").decide(original, async (it) =>
      (await this.hasDetail(it.id, "fixed_forward", "fix_work_item_id", fix))
        ? null
        : { patch: {}, actor: LINKS, reason: "fixed_forward", detail: { fix_work_item_id: fix } },
    );
  }

  async hasDetail(id: WorkItemId, reason: string, key: string, value: StateChangeDetail[string]): Promise<boolean> {
    return (await this.c.k.reader.listStateChanges(id)).some((c) => c.reason === reason && c.detail?.[key] === value);
  }
}

/**
 * Why `it` takes no verdict now, else null: closed without a merge (verdictRefusal), or no PR yet. A local item is
 * judged on the item itself (its local merge, or no merge yet); any other needs its PR.
 */
function noVerdictReason(it: WorkItem): string | null {
  const closed = verdictRefusal(it);
  if (closed !== null) return closed;
  return it.change_ref === null && it.source.type !== LOCAL_SOURCE ? "the work item has no PR yet" : null;
}

/** One work item ID in text: `wi_` and 8 to 32 lowercase hex characters (a short ID or the full one). */
const WORK_ITEM_ID = /(wi_[0-9a-f]{8,32})(?![\w-])/;

/** Whether `s` is a whole work item ID in that form, such as the part of a `factory/wi_<id>` branch after its prefix. */
function isWorkItemIdText(s: string): boolean {
  return new RegExp(`^${WORK_ITEM_ID.source}$`).test(s);
}

/**
 * The work item IDs a new item names as the cause (design §6): `since wi_<id>`, `Fixes wi_<id>` or `regression from
 * wi_<id>`, keywords case-insensitive, in order of first mention. No forge: the item ID is the factory's own.
 */
export function fixWorkItemIds(text: string): string[] {
  const re = new RegExp(`(?<![\\w-])(?:since|fixes|regression from)\\s+${WORK_ITEM_ID.source}`, "gi");
  return [...new Set([...text.matchAll(re)].map((m) => m[1]!).filter(isWorkItemIdText))];
}

/** A change ref in a state-change detail: a numbered change as its number (as before change refs), else the ref. */
function refDetail(ref: string | null): string | number | null {
  return ref === null ? null : (prNumber({ change_ref: ref }) ?? ref);
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "verdicts": VerdictsUnit;
  }
}

export default controllerUnit({
  name: "verdicts",
  create: (c: Ctx) => new VerdictsUnit(c),
  events: {
    verdict_submitted: (u, e) => ("reaction" in e ? u.handleReaction(e) : u.handleVerdict(e)),
    base_commit: (u, e) => u.recordReverts(e),
  },
});
