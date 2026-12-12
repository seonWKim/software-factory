// The delivery targets outbound runs (RFC 0015 §7): notify (owner notices, design 12-notification-channels), github-push, github-change, github-issue, github-comment,
// github-labels, slack-thread, local, tacit (the owner's ledger), and source for any other configured adapter. A process delivers only what one of its targets accepts; the rest
// waits for a process that has the adapter.

import type { SourceRef } from "../../shared/types.js";
import { GIT_TARGET, TACIT_TARGET, type ActionRow } from "../intents.js";
import { CHAT_NOTIFY_TYPE, chatNotifyTarget } from "./chat-notify.js";
import { deliverGit, gitAccepts } from "./local-git.js";
import { act, sourceNotice, type Delivery, type DeliveryTarget, type TargetDeps } from "./target.js";

const GITHUB = "github_issue";
const SLACK = "slack_thread";
const LOCAL = "local";

function typeOf(d: Delivery): string {
  return d.kind === "comment" ? d.source_type : d.row.source_type;
}

/** A split's phase filed under its parent (RFC 0015 M7), or a red base's fix item (design 03-risk). */
function filing(d: Delivery): boolean {
  return d.kind === "action" && (d.row.action === "file_sub_issue" || d.row.action === "file_fix_item");
}

type Adapter = NonNullable<ReturnType<TargetDeps["byType"]["get"]>>;

/** Whether `a` files what `d` asks: a sub-issue (`fileSubIssue`) or a standalone fix item (`fileIssue`). */
function files(a: Adapter | null, d: Delivery): boolean {
  if (a === null || d.kind !== "action") return false;
  return (d.row.action === "file_fix_item" ? a.fileIssue : a.fileSubIssue) !== undefined;
}

/** An owner notice for an adapter in `notify_channels`: only the notify target takes it. */
function notifying(d: Delivery): boolean {
  return d.kind === "action" && d.row.action === "notify";
}

/** A PR's status label goes through the forge, where PRs live (issue #273), labelled for the item's source. */
function prStatus(d: Delivery): { pr: number; item: SourceRef; status: string } | null {
  if (d.kind !== "action" || d.row.action !== "status" || typeof d.row.args.pr !== "number") return null;
  return { pr: d.row.args.pr, item: JSON.parse(String(d.row.args.item_source)) as SourceRef, status: String(d.row.args.status) };
}

export function buildTargets(t: TargetDeps): DeliveryTarget[] {
  const forge = t.forge;
  const adapter = (type: string) => t.byType.get(type) ?? null;
  const prOf = (target: SourceRef) => forge?.prNumberOf(target) ?? null;
  const notify = async (rows: readonly ActionRow[]) => {
    const to = adapter(rows[0]?.source_type ?? "");
    if (!to?.notifyOwner) throw new Error("notify delivers to an adapter with notifyOwner only");
    await to.notifyOwner(rows.map((r) => sourceNotice(to, r)));
  };
  return [
    chatNotifyTarget(t.chat),
    {
      // The owner's notices of one batch, one call to the adapter (one message); outbound calls deliverBatch.
      name: "notify",
      accepts: (d) => notifying(d) && adapter(typeOf(d))?.notifyOwner !== undefined,
      async deliver(d) {
        if (d.kind !== "action") throw new Error("notify delivers notices only");
        await notify([d.row]);
        return { url: null };
      },
      deliverBatch: notify,
    },
    {
      // A run's commit, from the factory repo to its forge branch (RFC 0015 M7). The forge reconciles first.
      name: "github-push",
      accepts: (d) => d.kind === "action" && d.row.action === "push" && forge?.pushBranch !== undefined,
      async deliver(d) {
        if (d.kind !== "action" || !forge?.pushBranch) throw new Error("github-push delivers pushes only");
        await forge.pushBranch({ repo: t.repo, branch: String(d.row.args.branch), sha: String(d.row.args.sha) });
        return { url: null };
      },
    },
    {
      // A branch's PR opened or the open one updated (RFC 0015 M7), a PR closed with one comment naming who closed
      // its issue (`{closer}` in `body_by`), and a PR merged at its reviewed head (a person's Merge), through the forge.
      name: "github-change",
      accepts: (d) =>
        d.kind === "action" && (((d.row.action === "close_pr" || d.row.action === "merge_pr") && forge !== null) || (d.row.action === "pr" && forge?.openPr !== undefined)),
      async deliver(d) {
        if (d.kind !== "action" || !forge) throw new Error("github-change delivers PR actions only");
        const a = d.row.args;
        if (d.row.action === "pr") {
          const labels = a.labels ? (JSON.parse(String(a.labels)) as Record<string, boolean>) : undefined;
          const pr = await forge.openPr!({
            branch: String(a.branch), base_ref: String(a.base_ref), title: String(a.title), body: String(a.body), ...(labels ? { labels } : {}),
          });
          return { url: pr.url, ref: String(pr.number) };
        }
        if (d.row.action === "merge_pr") {
          // The forge refuses a head that moved; a PR already merged answers its merge sha (`already`).
          const r = await forge.mergePr(Number(a.pr), String(a.head_sha), "merge");
          return { url: null, ref: JSON.stringify(r) };
        }
        await forge.closePr({
          pr: Number(a.pr),
          closed: JSON.parse(String(a.closed)) as SourceRef,
          marker: String(a.marker),
          body: (closer) => (closer?.login ? String(a.body_by).replace("{closer}", `@${closer.login}`) : String(a.body)),
        });
        return { url: null };
      },
    },
    {
      // A split's phase filed as a sub-issue of its parent, or a red base's fix item; the source looks for its marker
      // first (RFC 0015 M7).
      name: "github-issue",
      accepts: (d) => filing(d) && typeOf(d) === GITHUB && files(adapter(GITHUB), d),
      deliver: (d) => {
        if (d.kind !== "action") throw new Error("github-issue delivers filings only");
        return act(adapter(GITHUB)!, d.row);
      },
    },
    {
      name: "github-comment",
      accepts: (d) =>
        (d.kind === "comment" && prOf(d.target) !== null) ||
        ((d.kind === "comment" || d.row.action === "post") && typeOf(d) === GITHUB && adapter(GITHUB) !== null),
      async deliver(d) {
        if (d.kind === "action") return act(adapter(GITHUB)!, d.row);
        const pr = prOf(d.target);
        if (forge && pr !== null) return forge.postPrComment(pr, d.body, d.marker);
        return adapter(GITHUB)!.postComment(d.target, d.body, d.marker);
      },
    },
    {
      name: "github-labels",
      accepts: (d) => (prStatus(d) !== null && forge !== null) || (d.kind === "action" && typeOf(d) === GITHUB && adapter(GITHUB) !== null),
      async deliver(d) {
        const pr = prStatus(d);
        if (pr && forge) {
          await forge.setPrStatus(pr.item, pr.status as Parameters<typeof forge.setPrStatus>[1], pr.pr);
          return { url: null };
        }
        if (d.kind !== "action") throw new Error("github-labels delivers actions only");
        return act(adapter(GITHUB)!, d.row);
      },
    },
    {
      name: "slack-thread",
      accepts: (d) => typeOf(d) === SLACK && prStatus(d) === null && !notifying(d) && adapter(SLACK) !== null,
      deliver: (d) => (d.kind === "comment" ? adapter(SLACK)!.postComment(d.target, d.body, d.marker) : act(adapter(SLACK)!, d.row)),
    },
    {
      // A local item's surface is the store itself: nothing to write, but a split's phase and a red base's fix item
      // are filed through the local source (no network call). A merge queue landing and its base push are the factory
      // repo's (RFC 0015 M8), through the git the runtime gave this process.
      name: "local",
      accepts: (d) =>
        (typeOf(d) === LOCAL && (!filing(d) || adapter(LOCAL) !== null)) || (d.kind === "action" && gitAccepts(t.git ?? null, d.row)),
      async deliver(d) {
        if (d.kind === "action" && gitAccepts(t.git ?? null, d.row)) return deliverGit(t.git!, d.row);
        if (d.kind === "action" && filing(d)) return act(adapter(LOCAL)!, d.row);
        return { url: null };
      },
    },
    {
      // A pushback captured in the owner's ledger (issue #570): its CLI runs here, in the process that flushes.
      name: "tacit",
      accepts: (d) => d.kind === "action" && d.row.action === "tacit_capture" && t.tacit?.enabled === true,
      async deliver(d) {
        if (d.kind !== "action" || !t.tacit) throw new Error("tacit delivers captures only");
        const a = d.row.args;
        await t.tacit.capture({ session: String(a.session), proposal: String(a.proposal ?? ""), pushback: String(a.pushback ?? "") });
        return { url: null };
      },
    },
    {
      name: "source",
      accepts: (d) =>
        ![GITHUB, SLACK, LOCAL, GIT_TARGET, TACIT_TARGET, CHAT_NOTIFY_TYPE].includes(typeOf(d)) && prStatus(d) === null && !notifying(d) && adapter(typeOf(d)) !== null,
      deliver: (d) => (d.kind === "comment" ? adapter(d.source_type)!.postComment(d.target, d.body, d.marker) : act(adapter(typeOf(d))!, d.row)),
    },
  ];
}
