import { useQueryClient } from "@tanstack/react-query";
import { FileDiff } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useApi } from "../api.js";
import { PROPOSALS_API, type ProposalEvidence, type ProposalRow, type ProposalVerdict, type ProposalsView, postProposalVerdict } from "../api/proposals.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Card } from "../components/ui/card.js";
import { Dialog } from "../components/ui/dialog.js";
import { Disclosure } from "../components/ui/disclosure.js";
import { KeyValue, ValueBlock } from "../components/ui/key-value.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { ListRow, ROW_TITLE } from "../components/ui/list-row.js";
import { OverflowMenu } from "../components/ui/menu.js";
import { EmptyState, PageHeader } from "../components/ui/notice.js";
import { ErrorNote, Loading, LIST_BOX } from "../components/ui/parts.js";
import type { MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { errorLabel, localDateTime, relativeTime } from "../lib/format.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";

// The Proposals page (design 09-dashboard-proposals, issue #496): the improve run's suggested changes to an entity file,
// each with one verdict line over its golden evidence (catch and false-alarm rates before and after), and its file, case
// count and change behind "Details". Each is a ListRow; a waiting or held one shows Promote and has Promote, Hold (not
// once held) and Reject in its "⋯" menu. Promote and Reject cannot be undone, so each asks first in a Dialog; the
// verdict is POST /api/v1/proposals/verdict with the CSRF token, and nothing changes before it. A refused send shows in
// the dialog.

const muted = "text-xs text-pretty text-text-2";
/** A row's padding: tighter on a phone, as the Rules page's rows. */
const ROW_PAD = "max-sm:p-2";
const LEVEL: Readonly<Record<string, string>> = { pending: "warn", held: "info", promoted: "ok", rejected: "bad" };
const STATES: Readonly<Record<string, MessageKey>> = {
  pending: "proposals.state.pending", held: "proposals.state.held", promoted: "proposals.state.promoted", rejected: "proposals.state.rejected",
  watching: "proposals.state.watching", skipped: "proposals.state.skipped", withheld: "proposals.state.withheld",
};
const REASONS: Readonly<Record<string, MessageKey>> = {
  proposal_cap: "proposals.reason.proposal_cap", draft_failed: "proposals.reason.draft_failed", replay_failed: "proposals.reason.replay_failed",
};
/** A rate as the whole percent the row shows; null when it was not measured. */
const percent = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v * 100));
const pct = (v: number | null | undefined) => (percent(v) === null ? t("proposals.notMeasured") : `${percent(v)}%`);

/** Whether the change helps, in one line, from the percents the row shows: a rise in false alarms is always worse. */
function verdictLine(before: ProposalEvidence, after: ProposalEvidence): string {
  const [catchBefore, catchAfter] = [percent(before.catch_rate), percent(after.catch_rate)];
  const [alarmBefore, alarmAfter] = [percent(before.false_alarm_rate), percent(after.false_alarm_rate)];
  if (catchBefore === null || catchAfter === null || alarmBefore === null || alarmAfter === null) return t("proposals.verdictNotMeasured", { count: after.cases.length });
  if (alarmAfter > alarmBefore) return t("proposals.verdictWorseAlarms");
  if (catchAfter < catchBefore) return t("proposals.verdictWorseCatch");
  if (catchAfter > catchBefore) return t(alarmAfter < alarmBefore ? "proposals.verdictBetterFewer" : "proposals.verdictBetter", { points: catchAfter - catchBefore });
  return t("proposals.verdictSame");
}

function Evidence({ before, after }: { before: ProposalEvidence; after: ProposalEvidence }) {
  const rate = (k: "catch_rate" | "false_alarm_rate") => t("proposals.beforeAfter", { before: pct(before[k]), after: pct(after[k]) });
  return (
    <KeyValue
      data-evidence
      items={[
        { key: "catch", term: t("proposals.catch"), value: rate("catch_rate") },
        { key: "alarm", term: t("proposals.falseAlarm"), value: rate("false_alarm_rate") },
      ]}
    />
  );
}

/** The state's one line: why a row offers no verdict, or what came of it. A promoted row's line ends in a link to its work item. */
function stateLine(p: ProposalRow): ReactNode {
  if (p.state === "withheld") return t("proposals.withheldHelp");
  if (p.state === "rejected") return t("proposals.rejectedHelp");
  if (p.state === "skipped" && p.reason) return REASONS[p.reason] ? t(REASONS[p.reason]!) : t("proposals.skippedUnknown");
  if (!p.filed) return null;
  const open = t("proposals.filedOpen");
  const line = t("proposals.filed");
  return p.filed_item === null ? line : <>{line} <Link href={`${BASE}items/${p.filed_item}`} className={LINK_CLASS}>{open}</Link></>;
}

/** The verdicts that cannot be undone, each asked first in a Dialog: what confirming does, and its button. */
const CONFIRM: Readonly<Record<"promote" | "reject", { title: MessageKey; consequence: MessageKey; label: MessageKey }>> = {
  promote: { title: "proposals.confirmPromote", consequence: "proposals.consequencePromote", label: "proposals.promote" },
  reject: { title: "proposals.confirmReject", consequence: "proposals.consequenceReject", label: "proposals.reject" },
};

function ProposalItem({ p, token, needed }: { p: ProposalRow; token: string | null; needed: number }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState<"promote" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const promote = useRef<HTMLButtonElement>(null);
  // Where the dialog started: Promote's own button, or the ⋯ button when a menu item opened it (the item is gone when the menu closes).
  const [from, setFrom] = useState<"button" | "menu">("menu");
  const returnFocusTo = { get current() { return from === "button" ? promote.current : (menu.current?.querySelector<HTMLElement>("button[aria-haspopup]") ?? null); } };
  /** Sends the verdict; true when it was taken (or answered unchanged), false with the error shown where it was asked. */
  const decide = async (verdict: ProposalVerdict, show: (message: string) => void): Promise<boolean> => {
    if (token === null) return false;
    setBusy(true);
    setNote(null);
    try {
      const r = await postProposalVerdict(token, { id: p.id, verdict });
      if (!r.ok) {
        show(r.error);
        return false;
      }
      if (r.unchanged) setNote(t("proposals.unchanged"));
      await client.invalidateQueries({ queryKey: [PROPOSALS_API.list] });
      return true;
    } catch (err) {
      show(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const ask = (verdict: "promote" | "reject", origin: "button" | "menu") => {
    setFrom(origin);
    setError(null);
    setAsking(verdict);
  };
  const open = p.state === "pending" || p.state === "held";
  const decides = open && token !== null;
  const line = stateLine(p);
  const unknownCode = p.state === "skipped" && p.reason && !REASONS[p.reason] ? p.reason : null;
  const failure = errorLabel(p.error_code);
  const title = p.state === "watching" ? t("proposals.watchingTitle", { failure, count: p.run_count, needed })
    : p.state === "skipped" || p.state === "withheld" ? t("proposals.failedTitle", { failure, count: p.run_count })
    : t("proposals.title", { failure, count: p.run_count });
  return (
    <ListRow
      data-proposal={p.id}
      className={ROW_PAD}
      title={<p className={`${ROW_TITLE} font-medium`} title={title}>{title}</p>}
      details={
        <>
          <Badge level={LEVEL[p.state]}>{STATES[p.state] ? t(STATES[p.state]!) : p.state}</Badge>
          <span title={localDateTime(p.created_at)}>{t("proposals.when", { when: relativeTime(p.created_at, Date.now()) })}</span>
        </>
      }
      menu={
        decides && (
          <div ref={menu}>
            <OverflowMenu
              label={t("proposals.actions", { title })}
              items={[
                { label: t("proposals.promote"), action: "promote", disabled: busy, onSelect: () => ask("promote", "menu") },
                // Hold applies only to a waiting proposal: a held one does not show it.
                ...(p.state === "held" ? [] : [{ label: t("proposals.hold"), action: "hold", disabled: busy, onSelect: () => void decide("hold", setNote) }]),
                { label: t("proposals.reject"), action: "reject", danger: true, disabled: busy, onSelect: () => ask("reject", "menu") },
              ]}
            />
          </div>
        )
      }
    >
      {line && <p className={muted}>{line}</p>}
      {p.why && <p className="text-sm text-pretty">{`${t("proposals.why")}: ${p.why}`}</p>}
      {p.before && p.after && (
        <>
          <p className="text-sm font-medium text-pretty">{verdictLine(p.before, p.after)}</p>
          <Evidence before={p.before} after={p.after} />
        </>
      )}
      <Disclosure summary={t("proposals.showChange")}>
        <div className="flex flex-col gap-2">
          <KeyValue
            items={[
              { key: "file", term: t("proposals.file"), value: p.file, valueProps: { "data-raw": true } },
              ...(p.state === "withheld" && p.rules && p.rules.length > 0 ? [{ key: "rules", term: t("proposals.rulesFlagged"), value: p.rules.join(", "), valueProps: { "data-raw": true } }] : []),
              ...(unknownCode ? [{ key: "code", term: t("proposals.reasonCode"), value: unknownCode, valueProps: { "data-raw": true } }] : []),
              ...(p.before && p.after ? [{ key: "cases", term: t("proposals.cases"), value: t("proposals.caseCount", { count: p.after.cases.length }) }] : []),
            ]}
          />
          {p.diff && <ValueBlock>{p.diff}</ValueBlock>}
        </div>
      </Disclosure>
      {open && p.needs_human_merge && <p className={muted}>{t("proposals.humanMerge")}</p>}
      {open && token === null && <p className={muted}>{t("proposals.noDecide")}</p>}
      {decides && (
        <ButtonRow>
          <Button ref={promote} size="sm" disabled={busy} onClick={() => ask("promote", "button")}>{t("proposals.promote")}</Button>
        </ButtonRow>
      )}
      {note && <p role="alert" className="text-xs text-pretty break-words text-text-2">{note}</p>}
      {asking !== null && (
        <Dialog
          title={t(CONFIRM[asking].title, { title })}
          consequence={t(CONFIRM[asking].consequence)}
          confirmLabel={t(CONFIRM[asking].label)}
          confirmDisabled={busy}
          danger={asking === "reject"}
          error={error}
          onConfirm={() => void decide(asking, setError).then((done) => done && setAsking(null))}
          onClose={() => setAsking(null)}
          returnFocusTo={returnFocusTo}
        />
      )}
    </ListRow>
  );
}
function List({ title, description, rows, token, needed }: { title: string; description?: string; rows: ProposalRow[]; token: string | null; needed: number }) {
  if (rows.length === 0) return null;
  return (
    <Card title={title} description={description} count={rows.length}>
      <ul aria-label={title} className={`divide-y divide-border ${LIST_BOX}`}>
        {rows.map((p) => <ProposalItem key={p.id} p={p} token={token} needed={needed} />)}
      </ul>
    </Card>
  );
}

/** The Proposals page: those waiting for a verdict first, then the rest, from one read. */
export function ProposalsPage() {
  const q = useApi<ProposalsView>(PROPOSALS_API.list);
  const v = q.data;
  const waiting = v?.proposals.filter((p) => p.state === "pending" || p.state === "held") ?? [];
  const inStates = (...states: ProposalRow["state"][]) => v?.proposals.filter((p) => states.includes(p.state)) ?? [];
  // A plain block: PageHeader's bottom margin and each Card's top margin collapse to one 24 px gap (a flex gap would add them).
  return (
    <div>
      <PageHeader title={t("page.proposals")} description={t("proposals.intro")} />
      {q.isError ? <ErrorNote error={q.error} /> : !v ? <Loading label="loading.proposals" onRetry={() => void q.refetch()} /> : v.proposals.length === 0 ? (
        <EmptyState
          icon={FileDiff}
          title={t("proposals.empty")}
          description={t("proposals.emptyHelp")}
          action={<Link href={`${BASE}health?tab=failures`} className={`${LINK_CLASS} text-sm`}>{t("proposals.emptyAction")}</Link>}
          chatExample={t("proposals.emptyExample")}
        />
      ) : (
        <>
          <List title={t("proposals.waiting")} rows={waiting} token={v.csrf_token} needed={v.min_cases} />
          <List title={t("proposals.watching")} description={t("proposals.watchingCard")} rows={inStates("watching")} token={v.csrf_token} needed={v.min_cases} />
          <List title={t("proposals.decided")} description={t("proposals.decidedCard")} rows={inStates("promoted", "rejected")} token={v.csrf_token} needed={v.min_cases} />
          <List title={t("proposals.notMade")} description={t("proposals.notMadeCard")} rows={inStates("skipped", "withheld")} token={v.csrf_token} needed={v.min_cases} />
        </>
      )}
    </div>
  );
}
