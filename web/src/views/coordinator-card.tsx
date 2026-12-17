import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useMemo } from "react";
import { useApi } from "../api/client.js";
import { type CoordinatorAction, type CoordinatorView, useCoordinator } from "../api/coordinator.js";
import type { Session } from "../api/overview.js";
import { API } from "../api/routes.js";
import type { Items } from "../api/items.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Disclosure } from "../components/ui/disclosure.js";
import { ROW_LINK_CLASS } from "../components/ui/link-style.js";
import { copyToClipboard } from "../components/ui/copy.js";
import { announceStatus } from "../components/ui/dialog.js";
import { ROW_TITLE, ListRow } from "../components/ui/list-row.js";
import { EmptyState } from "../components/ui/notice.js";
import { ErrorNote, LIST_BOX, Loading } from "../components/ui/parts.js";
import { Switch } from "../components/ui/switch.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { itemPath } from "../pages.js";
import { localDateTime, relativeTime } from "../lib/format.js";
import { useNow } from "./common.js";
import { Outcome, useWrite } from "./settings-file-keys.js";

// The Coordinator card of the Work page (design 09-dashboard-system): above the work list, the coordinator's switch
// (one press sets the `coordinator` setting through POST /api/v1/settings, the Settings page's write, postSettings; the
// server checks the owner, and a refusal shows under the card), what it does now, when its next check is due (every
// 15 minutes) and its recent actions, newest first. One read: GET /api/v1/coordinator, the `coordinator.status`
// capability, read again after a write. Built from Card, ListRow, Switch, Badge and EmptyState; each action's Details hold
// its command, ids, stored reason and transcript.

const outcomeText = (o: string): string => {
  switch (o) {
    case "requested": return t("coordinator.outcome.requested");
    case "refused": return t("coordinator.outcome.refused");
    case "skipped": return t("coordinator.outcome.skipped");
    case "failed": return t("coordinator.outcome.failed");
    default: return o;
  }
};

/** What the coordinator is doing: off, waiting for its first check, or checking every interval. */
function activityText(v: CoordinatorView): string {
  if (!v.on) return t("coordinator.activityOff");
  return v.next_check_at === null ? t("coordinator.activityFirst") : t("coordinator.activityOn");
}

/** The row title's words by outcome: the task's title behind "Merged:", "Skipped:" or "Not merged:". */
function rowTitle(outcome: string, title: string): string {
  switch (outcome) {
    case "requested": return t("coordinator.row.requested", { title });
    case "skipped": return t("coordinator.row.skipped", { title });
    default: return t("coordinator.row.refused", { title });
  }
}

function ActionRow({ a, now, titles }: { a: CoordinatorAction; now: number; titles: ReadonlyMap<string, string> }) {
  const title = (a.work_item_id !== null ? titles.get(a.work_item_id) : undefined) ?? t("coordinator.untitled");
  const text = rowTitle(a.outcome, title);
  const link = a.transcript === null ? null : `storage:${a.transcript}`;
  return (
    <ListRow
      data-coordinator-action={`${a.cycle_id}:${a.seq}`}
      title={a.work_item_id === null
        ? <span className={ROW_TITLE} title={text}>{text}</span>
        : <Link href={itemPath(a.work_item_id)} data-raw className={cn(ROW_LINK_CLASS, ROW_TITLE)} title={text}>{text}</Link>}
      details={<>
        <Badge level={a.outcome === "failed" ? "failed" : undefined}>{outcomeText(a.outcome)}</Badge>
        {a.outcome === "refused" && <span>{t("coordinator.refusedLine")}</span>}
        <span title={localDateTime(a.at)}>{relativeTime(a.at, now)}</span>
      </>}
    >
      <Disclosure summary={t("coordinator.details")}>
        <div className="space-y-1 text-xs text-text-2">
          <p>{a.command}</p>
          <p>{t("coordinator.ids", { cycle: a.cycle_id, seq: a.seq })}</p>
          <p>{a.reason}</p>
          {link !== null && (
            <Button size="sm" onClick={() => void copyToClipboard(link).then((ok) => ok && announceStatus(t("copy.done")))}>
              <Copy aria-hidden className="size-4" />{t("coordinator.transcript")}
            </Button>
          )}
        </div>
      </Disclosure>
    </ListRow>
  );
}

function Body({ view, now, busy, onSwitch, titles }: { view: CoordinatorView; titles: ReadonlyMap<string, string>; now: number; busy: boolean; onSwitch(next: boolean): Promise<void> }) {
  const next = view.on && view.next_check_at !== null ? t("coordinator.next", { time: relativeTime(view.next_check_at, now) }) : null;
  return (
    <ul aria-label={t("coordinator.label")} className={cn("divide-y divide-border", LIST_BOX)}>
      <ListRow
        data-coordinator-status
        leading={<Switch checked={view.on} disabled={busy} onCheckedChange={(next) => void onSwitch(next)} aria-label={t("coordinator.switch")} />}
        title={<span className={ROW_TITLE}>{activityText(view)}</span>}
        details={<>
          {view.on && <span>{t("coordinator.every")}</span>}
          {next !== null && <span title={localDateTime(view.next_check_at ?? "")}>{next}</span>}
        </>}
      />
      {view.actions.map((a) => <ActionRow key={`${a.cycle_id}:${a.seq}`} a={a} now={now} titles={titles} />)}
    </ul>
  );
}

/**
 * Each work item's title by ID. It reads the closed-inclusive list the Work tab's tree reads (same query, so one request
 * per poll), because a merged task is closed and the plain list leaves it out.
 */
function useItemTitles(): ReadonlyMap<string, string> {
  const items = useApi<Items>(`${API.items}?closed=1`);
  return useMemo(() => new Map((items.data?.items ?? []).flatMap((i) => (i.title ? [[i.id, i.title] as const] : []))), [items.data]);
}

/** The Coordinator card: its switch, current activity, next check and recent actions. */
export function CoordinatorCard() {
  const now = useNow();
  const titles = useItemTitles();
  const q = useCoordinator();
  const client = useQueryClient();
  // The token from the session read; a missing or stale one is refreshed and retried once by postJson.
  const token = useApi<Session>(API.session, false).data?.csrf_token ?? "";
  const { busy, error, write } = useWrite(token);
  // The switch shows the stored value only: it moves when the read after a successful write says so.
  const onSwitch = async (next: boolean) => {
    if (await write({ action: "set", key: "coordinator", value: String(next) })) await client.invalidateQueries({ queryKey: ["/api/v1/coordinator"] });
  };
  return (
    <Card title={t("coordinator.title")} description={t("coordinator.description")} label={t("coordinator.label")}>
      {q.isError ? <ErrorNote error={q.error} /> : !q.data ? <Loading rows={2} label="loading.coordinator" onRetry={() => void q.refetch()} /> : (
        // One column with 16px between its blocks, so the switch's list and the empty state do not touch.
        <div className="flex flex-col gap-4">
          <Body view={q.data} titles={titles} now={now} busy={busy} onSwitch={onSwitch} />
          <Outcome error={error} done={null} />
          {q.data.on && q.data.actions.length === 0 && <EmptyState title={t("coordinator.noActions")} />}
        </div>
      )}
    </Card>
  );
}
