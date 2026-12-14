// Applies the status page's requests (the gate commands approve, reject, revise, retry and resolve, verdict, merge,
// and through the commands unit a sentence and a proposal's Confirm all and Cancel; anything else is refused).
// Moved out of the legacy controller (RFC 0015 M5); it reads through the kernel's reader and writes through the kernel.

import { refusalCodeOf, type RefusalCode } from "../../../shared/commands.js"; import { COMMANDS, mergeEntered } from "../../../core/commands.js"; import { MERGE_REQUESTED } from "../../../shared/phase.js"; import { APP_REQUEST, mergeQueued } from "../../../shared/phase.js"; import { refusalText } from "../../../shared/commands.js";
import { LOCAL_SOURCE, MERGE_COMMAND } from "../../../shared/local-commands.js";
import { type Actor, type StateChangeDetail, type UserId, type WorkItem, type WorkItemId } from "../../../shared/types.js";
import type { AppCommandRequest } from "../../../interfaces/factory-store.js";
import { AUTO, type CommandEvent, COMMAND, QUOTABLE_COMMAND } from "../support.js";
import type { Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

/** The app's gate commands, as the comment command each one is (design §4, app requests). */
const GATE: ReadonlyMap<string, Exclude<CommandEvent["kind"], "budget_continue">> = new Map([
  ["approve", "spec_approved"], ["reject", "spec_rejected"], ["revise", "revise_requested"], ["retry", "retry_requested"], ["resolve", "resolve_requested"],
]);
/** The commands applied from an app request, as a refusal names them. */
const APPLIED = "only `approve`, `merge`, `reject`, `resolve`, `retry`, `revise` and `verdict` are applied from an app request";

/** Why a gate command that met no refusal and left the item as it was is not marked done. */
const UNCHANGED = "nothing changed and the item still waits for you; send it again, or open the item to see what it waits for";

/** Applies the status page's requests (approve, reject, revise, retry, resolve, verdict, merge; anything else is refused). */
export class AppRequestsUnit {
  constructor(private readonly c: Ctx) {}

  /**
   * One app command request (design §4, app requests): `approve`, `reject`, `revise`, `retry` and `resolve` go through
   * the comment command path (CommandsUnit.gateCommand) with the request's user and edge passport: the same
   * `approve_spec` check, note scan, transition, standing-rule follow-up and reject close as the comment. `verdict` gets
   * the `/verdict` check, parser and store, keyed `app-<seq>`; `merge` on a local item with no PR goes to mergeLocal,
   * the same local merge as `factory merge`, and on any item with a PR to the PR merge (design §9, the Merge button).
   * Each puts the request's seq on the state change (a verdict on its key). The command box's sentence and a stored
   * proposal's Confirm all and Cancel go to the commands unit (`appProposal`). Any other command is refused. A refusal
   * is posted once on the item's source, keyed on the request, then stored on the row by the conditional mark. A
   * failed post leaves the request pending for the next tick. Safe to run twice: a request whose transition is
   * already stored (an earlier try, another replica, or the dashboard's request path: design 09-dashboard-app) is
   * marked applied, after the rest of a request-time approval (CommandsUnit.afterRequestApprove). The request path
   * writes nothing for a Merge: here a local item enters the merge queue (merge_pending → merge_queued,
   * merge_requested) before its merge runs, a refusal puts it back at merge_pending, and a Merge another request,
   * `factory merge`, `/merge` or auto mode queued is done already. An item with a PR asks the forge as before; its item stays merge_pending.
   */
  async applyAppRequest(r: AppCommandRequest): Promise<void> {
    const known = COMMANDS.some((c) => c.name === r.command);
    const gate = GATE.get(r.command);
    const name = gate ? COMMAND[gate] : r.command === "verdict" ? "/verdict" : QUOTABLE_COMMAND.test(r.command) ? r.command : null;
    const say = (reason: string) => (name ? refusalText(name, reason) : `The command was not applied: ${reason}.`);
    const raw = r.args.work_item_id;
    const id = typeof raw === "string" && raw !== "" ? (raw as WorkItemId) : null;
    const item = id ? await this.c.k.reader.getWorkItem(id) : null;
    if (!item) return this.finishAppRequest(r, null, say(id ? "the work item was not found" : "the request names no work item"));
    const key = `app-${r.seq}`;
    const applied = async () =>
      (await this.c.k.reader.listStateChanges(item.id)).some((c) => c.detail?.[APP_REQUEST] === r.seq && c.reason !== MERGE_REQUESTED) ||
      (r.command === "verdict" && (await this.c.k.reader.listVerdicts(item.id)).some((v) => v.comment_id === key));
    const note = typeof r.args.note === "string" ? r.args.note : undefined;
    const settle = async () => {
      if (gate === "spec_approved") await this.c.unit("commands").afterRequestApprove(item, r);
      await this.finishAppRequest(r, item, null);
    };
    if (await applied()) return settle();

    let refusal: string | null;
    if (r.command === MERGE_COMMAND) {
      // A local item with no PR takes the local merge; an item with a PR (a local item from the PR era too) its
      // PR's merge on the forge (design 05-sources). mergeLocal posts its own refusal under the same marker as
      // finishAppRequest's, so the thread gets it once; a PR merge's later refusal comes back under it too.
      const who = { user_id: r.actor };
      if (!(await this.enterMerge(item.id, r))) return settle();
      refusal = item.source.type === LOCAL_SOURCE && item.change_ref === null
        ? await this.c.unit("local-merge").mergeLocal(item.id, who, key, { [APP_REQUEST]: r.seq })
        : await this.c.unit("pr-events").requestPrMerge(item.id, who, key, { [APP_REQUEST]: r.seq });
    } else if (r.command === "verdict") {
      const principal = await this.c.unit("auth").allowed({ user_id: r.actor }, "record_verdict", item.id);
      refusal = "refuse" in principal ? principal.refuse : await this.c.unit("verdicts").verdictFrom(item.id, { comment_id: key, target: "issue" }, principal, note ?? "");
    } else if (gate) {
      refusal = await this.c.unit("commands").appGate(r, item, gate, key, note);
    } else {
      const proposal = this.c.unit("commands").appProposal(r, item, key);
      refusal = proposal ? await proposal : APPLIED + (known ? `; reply \`/${r.command}\` on the issue instead` : "");
    }
    // Refused here, but applied by a concurrent try of the same request (or the dashboard's request path): that one stands.
    if (refusal !== null && (await applied())) return settle();
    // Nothing refused it and nothing changed: said, so the press never ends in silence (design 09-dashboard-item-commands).
    if (refusal === null && gate) {
      const now = await this.c.k.reader.getWorkItem(item.id);
      if (now?.blocked_on === "human" && now.version === item.version) refusal = UNCHANGED;
    }
    if (refusal !== null && r.command === MERGE_COMMAND) await this.c.unit("merge-queue").returned(item.id, refusal);
    await this.finishAppRequest(r, item, refusal === null ? null : say(refusal), refusal === null ? null : refusalCodeOf(refusal));
  }

  /**
   * Enters a dashboard Merge: a local item at merge_pending moves to merge_queued, tagged with the request. False when
   * another request's Merge queued it already (that one runs the merge); true for this request's own entry, also
   * on a second try of it.
   */
  private async enterMerge(id: WorkItemId, r: AppCommandRequest): Promise<boolean> {
    await this.mergeEntered(id, r.actor, { [APP_REQUEST]: r.seq });
    const it = await this.c.k.reader.getWorkItem(id);
    if (!it || !mergeQueued(it)) return true;
    const entry = (await this.c.k.reader.listStateChanges(id)).filter((c) => c.reason === MERGE_REQUESTED).at(-1);
    return entry?.detail?.[APP_REQUEST] === r.seq;
  }

  /**
   * A local item at merge_pending moves to merge_queued (`mergeEntered`), by `by` (a factory user id or `system:auto`)
   * with `detail` on its state change: a dashboard Merge's request seq, or the merge queue's merge key when it creates
   * the entry of a `factory merge`, `/merge` or auto mode merge. Nothing changes for an item queued already.
   */
  async mergeEntered(id: WorkItemId, by: string, detail: StateChangeDetail): Promise<void> {
    const actor: Actor = by === AUTO.id ? AUTO : { kind: "user", id: by as UserId };
    await this.c.unit("transitions").decide(id, (it) => mergeEntered(it, actor, detail));
  }

  /** Posts `text` (a refusal) once on the item's source, keyed on the request, then marks the request handled. */
  async finishAppRequest(r: AppCommandRequest, item: WorkItem | null, text: string | null, code: RefusalCode | null = null): Promise<void> {
    if (text !== null) {
      this.c.k.d.log.info("app command refused", { request_seq: r.seq, work_item_id: item?.id ?? null, command: r.command.slice(0, 64) });
      if (item) await this.c.unit("outbox").post(item, item.source, text, `<!-- factory:refused:app-${r.seq} -->`);
    }
    await this.c.k.commit({ writes: [{ kind: "app_request_handled", seq: r.seq, refusal: text, code }] });
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "app-requests": AppRequestsUnit;
  }
}

export default controllerUnit({
  name: "app-requests",
  create: (c: Ctx) => new AppRequestsUnit(c),
});
