import { useEffect, useId, useMemo, useState } from "react";
import { API, type ItemRow as Item, type Items, type Overview, type SystemAction, type UnreviewedMerges, mergeCheckLabel, mergeInFlight, useApi, useItems } from "../api.js";
import { Button, buttonClass } from "../components/ui/button.js";
import { CutText } from "../components/ui/clamp.js";
import { Dialog } from "../components/ui/dialog.js";
import { DisclosureChevron } from "../components/ui/disclosure.js";
import { BLOCK_LINK_CLASS, LINK_CLASS, ROW_LINK_CLASS } from "../components/ui/link-style.js";
import { ErrorNote, HOVER_FILL, LIST_BOX } from "../components/ui/parts.js";
import { en, type MessageKey } from "../i18n/en.js";
import { localDateTime, relativeTime, whyText } from "../lib/format.js";
import { t } from "../i18n/index.js";
import { Link } from "../nav.js";
import { itemPath } from "../pages.js";
import { changesNothing } from "../../../src/shared/item-decision.js";
import { type NeedGroup, allowEntries, closePlanWords, needGroup, needsYou } from "./common.js";
import { ItemDecision } from "./decision-card.js";
import { useCommandSend } from "./command-send.js";
import { NEED_BUTTON, NeedActions, NeedButton, PRIMARY_KEY, pathsOf, primaryOf, sendErrorTexts, useMergeReply } from "./item-commands.js";
import { FloorStatus } from "./pages.js";
import { CheckRow } from "./system-banner.js";
import { OutcomeText } from "./command-box.js";
import { Card, CardSection, SUB_TITLE } from "../components/ui/card.js";
import { Badge, StatusBadge } from "../components/ui/badge.js";
import type { MenuItem } from "../components/ui/menu.js";
import { ListRow, ROW_TITLE } from "../components/ui/list-row.js";
import { cn } from "../lib/cn.js";
import { ItemRow } from "./item-row.js";
import { lastLook, markLook } from "../lib/last-look.js";

/**
 * A built task's work item state as one pill: the state table's label, except that a Merge under way says where it
 * is, as the item page's button does (the server's pending request rule: "Merge queued (position N)", "Checking
 * build"), with no Merge button.
 */
const ItemState = ({ it }: { it: Item }) => <StatusBadge state={it.item_phase}>{mergeInFlight(it.merge) ? it.merge.reason : undefined}</StatusBadge>;

/** A reason that is only a short status code ("failed: spec_conflict"): shown as a chip beside the badge, not as a line. */
const CODE_REASON = /^[a-z][a-z ]{0,20}: [a-z0-9_.-]{1,40}$/i;
/** A catalog key built from a code, when the catalog has it. */
const known = (key: string): MessageKey | null => (key in en ? (key as MessageKey) : null);

/**
 * What an item waits for, in one sentence: that its plan changes nothing here; else the need's reason (an agent's or a plan's question, a failed run's message),
 * else what a recurring failure means, else the why's text. A plan with no question has none: its group and its Approve
 * button say it.
 */
function askText(it: Item): string {
  if (changesNothing(it.commands ?? [])) return Object.values(closePlanWords(it.commands ?? [])).join(" ");
  if (it.need?.reason) return it.need.reason;
  const meaning = it.cause ? known(`failure.${it.cause}.meaning`) : null;
  if (meaning) return t(meaning);
  if (it.why?.reason_code === "rule_of_two") return t("needs.startBuilding");
  return it.why && it.why.reason_code !== "spec_pending" ? whyText(it.why) : "";
}

/** A row's reason line: why a Merge cannot run now (its files in conflict, else the server's reason), else askText. */
function needReason(it: Item): string {
  if (needGroup(it) !== "merge") return askText(it);
  if (it.merge_check?.state === "conflicts") return mergeCheckLabel(it.merge_check);
  // A check or a merge under way: the button says it.
  return it.merge_check?.state === "checking" || mergeInFlight(it.merge) ? "" : (it.merge?.reason ?? "");
}

/**
 * The command one press settles the row with (NeedButton): Merge, or Approve on a plan that asks nothing (a plan
 * waiting for approval, or an approved one waiting to start) when the viewer may send it as it is. Any other row opens
 * its item, where the question and its evidence are.
 */
function buttonOf(it: Item): "merge" | "approve" | undefined {
  const group = needGroup(it);
  if (group === "merge") return "merge";
  const plan = it.item_phase === "needs_approval" || it.why?.reason_code === "rule_of_two";
  if (group !== "approve" || !plan || it.need?.reason) return undefined;
  const approve = primaryOf(it.commands ?? []);
  return approve?.name === "approve" && approve.over_cap === undefined && pathsOf(approve).length === 0 ? "approve" : undefined;
}

/**
 * The "⋯" menu of a waiting item, as in every Needs you row: its primary command first (Merge, Approve, Retry or
 * Answer) unless the row shows it as a button (`shown`), then its other commands, then `extra` (the row's own actions).
 * `cmd`: the row's sends (useCommandSend); `inlineErrors` false leaves a failed send's error to the row.
 */
function RowActions({ it, cmd, inlineErrors = true, extra, label, shown }: { it: Item; cmd: ReturnType<typeof useCommandSend>; inlineErrors?: boolean; extra?: readonly MenuItem[]; label?: string; shown?: "merge" | "approve" | undefined }) {
  const checking = it.merge_check?.state === "checking";
  return <NeedActions id={it.id} title={it.title ?? it.id} commands={it.commands ?? []} pr={it.change_ref} group={needGroup(it)} merge={it.merge} checking={checking} cmd={cmd} allow={allowEntries(needReason(it))} inlineErrors={inlineErrors} extra={extra} label={label} shown={shown} />;
}

/** The work item a built task links to, from the items list; undefined while it loads or when the list lacks it. */
export function useWorkItem(id: string | null): Item | undefined {
  const items = useApi<Items>(API.items).data?.items;
  return id === null ? undefined : items?.find((i) => i.id === id);
}

/** True when the item waits on the owner (it is in Needs you): an open task's row then puts its commands in the row's menu. */
export const waitsOnOwner = (it: Item | undefined): it is Item => it !== undefined && needsYou([it]).length > 0;

/** An open task's menu when its work item waits on the owner: the item's commands first, then the task's own `extra`. */
export function TaskItemMenu({ it, extra, label }: { it: Item; extra: readonly MenuItem[]; label: string }) {
  const cmd = useCommandSend(it.id);
  return <RowActions it={it} cmd={cmd} extra={extra} label={label} />;
}

/**
 * The work item's state on a task's row. On an open task's row (`open`) a waiting item shows its state badge, its
 * commands in the row's menu (it is a Needs you row too); a done task's row keeps the plain state. Any other state is a
 * button that opens its commands in a Dialog; nothing while the items list lacks the item.
 */
export function WorkState({ id, title, open: taskOpen }: { id: string; title: string; open: boolean }) {
  const it = useWorkItem(id);
  const [open, setOpen] = useState(false);
  if (!it) return null;
  // Its commands are in the row's menu (TaskItemMenu).
  if (taskOpen && waitsOnOwner(it)) return <ItemState it={it} />;
  return (
    <>
      <Button size="sm" variant="ghost" aria-label={t("tasks.stateOpen", { title })} onClick={() => setOpen(true)}>
        <ItemState it={it} />
      </Button>
      {open && (
        <Dialog title={it.title ?? title} confirmLabel={t("tasks.stateClose")} onConfirm={() => setOpen(false)} onClose={() => setOpen(false)}>
          <div className="flex flex-col gap-6">
            <p><Link href={itemPath(id)} className={LINK_CLASS}>{t("tasks.stateFull")}</Link></p>
            <ItemDecision id={id} commands={it.commands ?? []} replies={[]} />
          </div>
        </Dialog>
      )}
    </>
  );
}

const GROUPS: readonly [NeedGroup, MessageKey][] = [["merge", "needs.groupMerge"], ["approve", "needs.groupApprove"], ["answer", "needs.groupAnswer"]];

/** Since when an ask waits: the age, its exact local time on hover. */
const Waited = ({ since }: { since: string }) => (
  <time dateTime={since} title={t("needs.waitingSince", { time: localDateTime(since) })}>{relativeTime(since, Date.now())}</time>
);

/**
 * One Needs you row, an ItemRow in its `ask` layout: the item's title linking to it, how long it has waited, its one
 * button (NeedButton's Merge or Approve, else Open), the "⋯" menu with the other commands, and under the title why it
 * waits (needReason, on up to two lines; it links to the item's latest thread entry when the need names one). No state or rank
 * label: the group and the button say them. A failed send's error and a merge's refusal are the row's last line, never
 * the menu cell (design-system/patterns.md C-050). `member`: an item listed in its cause's row, which says the reason
 * and has the button.
 */
function WorkRow({ it, member = false }: { it: Item; member?: boolean }) {
  const cmd = useCommandSend(it.id);
  const merge = useMergeReply(it.id, needGroup(it), it.merge, cmd);
  const errors = [...new Set([...sendErrorTexts(cmd.local), ...(merge.outcome?.tone === "error" ? [merge.outcome.text] : [])])];
  const reason = member ? "" : needReason(it);
  const shown = member ? undefined : buttonOf(it);
  const conflicts = it.merge_check?.state === "conflicts" ? it.merge_check.conflicts : null;
  const toNeed = it.need?.anchor ? `${itemPath(it.id)}#${it.need.anchor}` : null;
  const title = it.title ?? t("item.untitled");
  const code = CODE_REASON.test(reason);
  const said = code ? <Badge>{reason}</Badge> : <CutText text={reason} {...(conflicts && { title: conflicts.join("\n") })} />;
  const linked = toNeed ? <Link href={toNeed} aria-label={reason} className={cn(ROW_LINK_CLASS, "-my-0.5 py-0.5 text-text-2 focus-visible:-outline-offset-2")}>{said}</Link> : said;
  return (
    <ItemRow
      layout="ask"
      variant="comfortable"
      itemId={it.id}
      data-key={it.id}
      {...(member && { className: "px-0 py-1" })}
      title={title}
      titleRaw={it.title !== null}
      href={itemPath(it.id)}
      why={reason !== "" && <span data-need className="block">{linked}</span>}
      details={it.change_ref !== null && <span className="shrink-0 tabular-nums">#{it.change_ref}</span>}
      age={<Waited since={it.since} />}
      action={shown ? (
        <NeedButton command={shown} id={it.id} title={title} merge={it.merge} checking={it.merge_check?.state === "checking"} reply={merge} cmd={cmd} />
      ) : !member && (
        <Link href={itemPath(it.id)} data-open aria-label={t("needs.actionFor", { action: t("needs.actOpen"), title })} className={buttonClass({ size: "sm", className: cn(NEED_BUTTON, HOVER_FILL) })}>{t("needs.actOpen")}</Link>
      )}
      menu={<RowActions it={it} cmd={cmd} inlineErrors={false} shown={shown} />}
      second={errors.length > 0 && (
        <div data-row-error className="flex min-w-0 flex-col gap-1">
          {errors.map((text) => <OutcomeText key={text} outcome={{ tone: "error", text }} />)}
        </div>
      )}
    />
  );
}

/** A shared cause in a few words: its failure's title, else the first sentence of the failure's words; never the code. */
function causeName(it: Item): string {
  const title = known(`failure.${it.cause}.title`);
  return title ? t(title) : String(it.why?.params.failure ?? t("needs.causeUnknown")).split(" (")[0]!;
}

/**
 * The one row of the items one recurring failure holds ("Tests time out: 3 items held"): the cause and the count, what
 * it means and what to do (in full, at every width), the longest wait, and its one button, which lists the items in place, each linking to its page with its
 * commands in its "⋯" menu. Closed until opened; `p` presses the button, as a row's primary.
 */
function CauseRow({ cause, items }: { cause: string; items: readonly Item[] }) {
  const [open, setOpen] = useState(false);
  const list = useId();
  const name = t("needs.causeHeld", { cause: causeName(items[0]!), count: items.length });
  const meaning = known(`failure.${cause}.meaning`);
  const next = known(`failure.${cause}.next`);
  const label = t(open ? "needs.hideItems" : "needs.showItems");
  return (
    <ItemRow
      layout="ask"
      variant="comfortable"
      data-key={`cause:${cause}`}
      data-cause={cause}
      title={name}
      why={meaning && next && <p data-need className="text-pretty">{t(meaning)} {t(next)}</p>}
      age={<Waited since={items.reduce((a, it) => (it.since < a ? it.since : a), items[0]!.since)} />}
      action={
        <Button size="sm" data-shortcut={PRIMARY_KEY} aria-expanded={open} aria-controls={open ? list : undefined} aria-label={t("needs.actionFor", { action: label, title: name })} className={cn("group", NEED_BUTTON)} onClick={() => setOpen(!open)}>
          <DisclosureChevron open={open} />
          {label}
        </Button>
      }
    >
      {open && (
        <ul id={list} aria-label={name} className="mt-2 divide-y divide-border border-t border-border pt-1">
          {items.map((it) => <WorkRow key={it.id} it={it} member />)}
        </ul>
      )}
    </ItemRow>
  );
}

/** A group's rows: one per item, and one per cause that holds two items or more, in the place of its first item. */
function needRows(items: readonly Item[]) {
  return items.flatMap((it) => {
    const cause = it.cause ?? null;
    const same = cause === null ? [it] : items.filter((x) => x.cause === cause);
    if (cause === null || same.length < 2) return [<WorkRow key={it.id} it={it} />];
    return same[0] === it ? [<CauseRow key={cause} cause={cause} items={same} />] : [];
  });
}

/**
 * The Needs you rows as one compact list per group: the waiting items under Merge, Approve, Answer or fix, then the
 * system actions (`checks`, each open alarm its own row) under Check, in that order; no group, no heading, for no row.
 */
export function NeedsList({ items, checks = [] }: { items: readonly Item[]; checks?: readonly SystemAction[] }) {
  const groups = GROUPS.map(([group, title]) => ({ title: t(title), rows: needRows(items.filter((it) => needGroup(it) === group)) }))
    .concat({ title: t("needs.groupCheck"), rows: checks.map((a, i) => <CheckRow key={`${a.code}:${i}`} action={a} />) })
    .filter((g) => g.rows.length > 0);
  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <div key={g.title} className="space-y-1">
          <h3 className={SUB_TITLE}>{g.title}</h3>
          <ul aria-label={g.title} className={`divide-y divide-border ${LIST_BOX}`}>
            {g.rows}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** The time of a held ask's "Held until HH:MM" rank reason; null when the ask is not held. */
const heldTime = (it: Item): string | null => (it.held ? /^Held until (.+)$/.exec(it.rank_reason ?? "")?.[1] ?? null : null);

/** The merge's risk badge: its stored verdict (failed, reverted), else "Not reviewed". */
function riskOf(verdict: string | null | undefined): { key: "tasks.riskFailed" | "tasks.riskReverted" | "tasks.riskUnreviewed"; level: string | undefined; help?: "tasks.riskFailedHelp" | "tasks.riskRevertedHelp" } {
  if (verdict === "failed") return { key: "tasks.riskFailed", level: "failed", help: "tasks.riskFailedHelp" };
  if (verdict === "reverted") return { key: "tasks.riskReverted", level: "failed", help: "tasks.riskRevertedHelp" };
  return { key: "tasks.riskUnreviewed", level: undefined };
}

type Merge = UnreviewedMerges["merges"][number];

/**
 * One merged PR as a row: its title as the link to the PR (as stored, `data-raw`; "PR #436" for a row recorded before
 * titles were kept), then "#436", its risk badge (`risk`), and its checks and review links. The repository is not on
 * the row: the list names it once per group when merges from more than one appear.
 */
function MergeRow({ m, risk }: { m: Merge; risk: boolean }) {
  const label = m.title ?? t("tasks.mergeLink", { ref: m.change_ref });
  const r = riskOf(m.check_verdict);
  const raw = m.title ? { "data-raw": true, title: m.title } : {};
  return (
    <ListRow
      data-key={m.change_ref}
      title={m.review_url ? <a href={m.review_url} target="_blank" rel="noreferrer" {...raw} className={cn(ROW_TITLE, "leading-6", BLOCK_LINK_CLASS)}>{label}</a> : <span {...raw} className={ROW_TITLE}>{label}</span>}
      details={
        <>
          {m.title && <span data-ref className="tabular-nums">{t("tasks.mergeRef", { ref: m.change_ref })}</span>}
          {risk && <span data-risk><span title={r.help && t(r.help)}><Badge level={r.level}>{t(r.key)}</Badge></span></span>}
          {m.checks_url && <a href={m.checks_url} target="_blank" rel="noreferrer" className={LINK_CLASS}>{t("tasks.checksLink")}</a>}
          {m.review_url && <a href={m.review_url} target="_blank" rel="noreferrer" className={LINK_CLASS}>{t("tasks.reviewLink")}</a>}
        </>
      }
    />
  );
}

const MergeRows = ({ merges, label, risk }: { merges: readonly Merge[]; label: string; risk: boolean }) => (
  <ul aria-label={label} className={`divide-y divide-border ${LIST_BOX}`}>
    {merges.map((m) => <MergeRow key={`${m.project}:${m.change_ref}`} m={m} risk={risk} />)}
  </ul>
);

/** The merges in one list; with merges from more than one repository, one group per repository under its name, in first-seen order. */
function MergeList({ merges, title, description, risk }: { merges: readonly Merge[]; title: string; description: string; risk: boolean }) {
  const repos = [...new Set(merges.map((m) => m.project ?? ""))];
  return (
    <Card title={title} description={description} badge={<span data-count className="text-sm text-text-3 tabular-nums">{merges.length}</span>}>
      {repos.length < 2 ? <MergeRows merges={merges} label={title} risk={risk} /> : repos.map((repo) => (
        <CardSection key={repo} title={repo || t("format.unknown")}>
          <MergeRows merges={merges.filter((m) => (m.project ?? "") === repo)} label={`${title}: ${repo || t("format.unknown")}`} risk={risk} />
        </CardSection>
      ))}
    </Card>
  );
}

/**
 * The merged-without-you and worth-sampling cards (design 09-dashboard-tasks): the PRs that merged with no work item.
 * The first lists those since the owner's last look (this browser's local storage; a first visit the last 7 days); the
 * second all of them, failed or reverted first, then newest first. A merge is urgent: no review time holds it.
 * The last look is read once at mount and stored then, so these cards keep their rows while the page is open.
 */
function MergeCards() {
  const merges = useApi<UnreviewedMerges>(API.unreviewedMerges, 30_000).data?.merges;
  const [since] = useState(() => lastLook(Date.now()));
  useEffect(() => markLook(Date.now()), []);
  if (!merges || merges.length === 0) return null;
  const fresh = merges.filter((m) => Date.parse(m.recorded_at) > since);
  const bad = (m: Merge) => (m.check_verdict === "failed" || m.check_verdict === "reverted" ? 0 : 1);
  // Array.sort is stable: the API's newest-first order holds within each verdict.
  const sample = [...merges].sort((a, b) => bad(a) - bad(b));
  return (
    <>
      {fresh.length > 0 && <MergeList merges={fresh} title={t("tasks.mergedWithoutYou")} description={t("tasks.mergedAwayHelp")} risk={false} />}
      <MergeList merges={sample} title={t("tasks.worthSampling")} description={t("tasks.sampleHelp")} risk />
    </>
  );
}

/**
 * The Tasks page's Needs you section (design 09-status-page): every open item that waits on the owner, also one shown
 * on an open task's row, and under All projects every system action in the Check group, with their count: the same
 * rows the overview's `needs_you` counts. `linked` (the open tasks' work item IDs) is null while the Tasks read loads,
 * and the section waits for it. `project` (the page's tabs) limits it to items built from that project's tasks, with
 * no Check group. Under All projects the factory's notice and claim pauses follow. Nothing shows when nothing waits.
 */
export function NeedsYou({ project, linked }: { project: string | null; linked: ReadonlySet<string> | null }) {
  const items = useItems(project);
  const overview = useApi<Overview>(API.overview);
  const rows = items.data?.items;
  const needs = useMemo(() => needsYou(rows ?? []), [rows]);
  const checks = project === null ? (overview.data?.system_actions ?? []) : [];
  const status = project === null && <FloorStatus />;
  if (items.isError) return <><ErrorNote error={items.error} />{status}</>;
  const held = needs.filter((it) => it.held === true);
  const count = needs.length - held.length + checks.length;
  const until = held.map(heldTime).find((x) => x !== null);
  return (
    <>
      {linked !== null && needs.length + checks.length > 0 && (
        <Card title={t("page.needs")} count={count}>
          {held.length > 0 && until && <p className="mb-3 text-sm text-text-2">{t("tasks.heldUntil", { count: held.length, time: until })}</p>}
          <NeedsList items={needs} checks={checks} />
        </Card>
      )}
      {project === null && <MergeCards />}
      {status}
    </>
  );
}
