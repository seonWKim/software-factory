import { ListTodo } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { API, type Items, type Overview, type PausesView, type QueueRow, useApi } from "../../api.js";
import { Button } from "../../components/ui/button.js";
import { ButtonRow } from "../../components/ui/button-row.js";
import { Card } from "../../components/ui/card.js";
import { Input } from "../../components/ui/input.js";
import { LINK_CLASS } from "../../components/ui/link-style.js";
import { EmptyState, Notice, PageToolbar } from "../../components/ui/notice.js";
import { ErrorNote, Loading } from "../../components/ui/parts.js";
import { SegmentedControl } from "../../components/ui/segmented-control.js";
import { Tabs } from "../../components/ui/tabs.js";
import { t } from "../../i18n/index.js";
import { useStoredChoice } from "../../lib/stored-choice.js";
import { Link } from "../../nav.js";
import { BASE } from "../../pages.js";
import { GROUP_LABELS, ITEM_STATES, STATE_GROUPS, type StateGroup, groupOf, groupStates, isGroup, stateLabel } from "../../../../src/shared/states.js";
import { ItemsTable, QueueTable, byId, useNow } from "../common.js";
import { CoordinatorCard } from "../coordinator-card.js";
import { ItemsTree, type View, VIEW_KEY, useExpanded } from "../tree.js";
import { type TreeFilter, buildTree, defaultExpanded, itemMatches, parentIds } from "../tree-model.js";

/**
 * The Work filter named by the `state` query parameter (the Queue page's old address leads here): a group or one item
 * state; `closed`, from older links, is the Finished group. An unknown value, or a Needs you one, is no filter.
 */
function initialState(): string | null {
  const s = new URLSearchParams(location.search).get("state");
  if (s === "closed") return "finished";
  const known = s !== null && (isGroup(s) || (ITEM_STATES as readonly string[]).includes(s));
  // The Needs you group has no tab here: the Tasks tab's Needs you section lists those items, so its filter is no filter.
  return known && groupOfFilter(s) !== NEEDS ? s : null;
}

/** The group Work leaves out of its filter tabs: the Tasks tab's Needs you section shows the same items. */
const NEEDS: StateGroup = "needs";
/** The filter tabs' groups. */
const WORK_GROUPS = STATE_GROUPS.filter((g) => g !== NEEDS);

/** The selected filter's group: the group itself, or the group a state is in; null for All. */
const groupOfFilter = (state: string | null): StateGroup | null => (state === null ? null : isGroup(state) ? state : (groupOf(state) ?? null));

const ALL = "all";
const VIEW_OPTIONS: { id: View; label: string }[] = [{ id: "tree", label: t("items.tree") }, { id: "list", label: t("items.list") }];

/** The items a link named (`/app/items?ids=wi_1,wi_2`, from the Failures page); null for no such filter. */
function initialIds(): ReadonlySet<string> | null {
  const ids = new URLSearchParams(location.search).get("ids");
  return ids ? new Set(ids.split(",").filter(Boolean)) : null;
}

/** The queued runs: the one source of Work's Queued list, its filter count and its "N queued" (the same runs as overview.queued). */
function useQueuedRuns() {
  return useApi<{ queue: QueueRow[] }>(API.queue);
}

/**
 * The Tasks page's Work tab (`/app/tasks?tab=work`, design 09-dashboard-tasks): every work item as a tree (the default)
 * or, with the List toggle, the flat list; filterable by state and search. `switcher` is the page's Tasks | Work switch,
 * first in the toolbar; `toTasks` switches to the Tasks tab, for the empty list's Add a task.
 */
export function WorkTab({ switcher, toTasks }: { switcher: ReactNode; toTasks: () => void }) {
  const now = useNow();
  // The saved view: the tree unless the browser chose the list.
  const [view, setView] = useStoredChoice<View>(VIEW_KEY, ["tree", "list"], "tree");
  const [state, setState] = useState<string | null>(initialState);
  const [q, setQ] = useState("");
  const [ids, setIds] = useState<ReadonlySet<string> | null>(initialIds);
  const [showClosed, setShowClosed] = useState(false);
  const [showSystem, setShowSystem] = useState(false);
  const tree = view === "tree";
  const queuedView = state === "queued";
  // One request per poll: the tree reads every row once and filters in the page, the list asks the server.
  const params = new URLSearchParams();
  if (tree || ids) params.set("closed", "1");
  else if (!queuedView) {
    if (state) params.set("state", state);
    if (q.trim()) params.set("q", q.trim());
  }
  if (showSystem) params.set("system", "1");
  const query = params.toString();
  const items = useApi<Items>(query ? `${API.items}?${query}` : API.items);
  const overview = useApi<Overview>(API.overview);
  const pauses = useApi<PausesView>(API.pauses);
  const queue = useQueuedRuns();
  const rateLimit = pauses.data?.pauses.find((x) => x.name === "rate_limit");
  const rows = items.data?.items ?? [];
  const filter: TreeFilter = { state, q, showClosed, showSystem, ids };
  const nodes = useMemo(() => buildTree(rows, filter), [items.data, state, q, showClosed, showSystem, ids]);
  const [expanded, setExpanded] = useExpanded(defaultExpanded(nodes));
  const itemsById = useMemo(() => byId(items.data?.items), [items.data]);
  // The tree, and a list narrowed to named items, read every row and filter in the page.
  const local = tree || ids !== null;
  // Running, with no search and no named items, is the server's count of runs whose status is running, as Activity's Running now.
  const narrowed = !!q.trim() || ids !== null;
  const counted = (s: string) => (s === "queued" ? (queue.data?.queue.length ?? "…") : s === "running" && !narrowed && items.data ? items.data.counts.running : local ?rows.filter((r) => itemMatches(r, { state: s, q, showClosed, showSystem, ids })).length : (items.data?.facets.state[s] ?? 0));
  const group = groupOfFilter(state);
  // A group or state tab with no rows is hidden, unless it is the one selected.
  const shows = (s: string) => s === state || s === group || counted(s) !== 0;
  // All, with no search, no named items and closed items hidden, is the server's open count (stage not CLOSED), as Activity's Open items.
  const allCount = !narrowed && !showClosed && items.data ? items.data.counts.open : local ? rows.filter((r) => itemMatches(r, { state: null, q, showClosed, showSystem, ids })).length : (items.data?.facets.allStates ?? "");
  return (
    <>
      <PageToolbar
        tabs={
          <div className="flex min-w-0 flex-col gap-2">
            {switcher}
            <Tabs
              label={t("items.filterByState")}
              options={[
                { id: ALL, label: t("items.filterCount", { label: t("items.all"), count: allCount }) },
                ...WORK_GROUPS.filter(shows).map((g) => ({ id: g, label: t("items.filterCount", { label: GROUP_LABELS[g], count: counted(g) }) })),
              ]}
              value={group ?? ALL}
              onChange={(id) => setState(id === ALL ? null : id)}
            />
            {group && (
              <Tabs
                label={t("items.filterGroup", { group: GROUP_LABELS[group] })}
                options={[
                  { id: group, label: t("items.filterCount", { label: t("items.all"), count: counted(group) }) },
                  // `closed` is the Finished group's older link value (src/shared/states.ts inStateFilter): All shows those rows.
                  ...groupStates(group).filter((s) => s !== "closed" && shows(s)).map((s) => ({ id: s, label: t("items.filterCount", { label: stateLabel(s), count: counted(s) }) })),
                ]}
                value={state ?? group}
                onChange={setState}
              />
            )}
          </div>
        }
      >
        <Input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("items.searchPlaceholder")}
          aria-label={t("items.searchLabel")}
          className="w-full max-w-sm"
        />
        <SegmentedControl label={t("items.view")} options={VIEW_OPTIONS} value={view} onChange={setView} />
        <ButtonRow>
          {tree && <Button size="sm" aria-pressed={showClosed} onClick={() => setShowClosed(!showClosed)}>{t("items.showClosed")}</Button>}
          <Button size="sm" aria-pressed={showSystem} onClick={() => setShowSystem(!showSystem)}>{t("items.showSystem")}</Button>
          {tree && <Button size="sm" onClick={() => setExpanded(parentIds(nodes))}>{t("items.expandAll")}</Button>}
          {tree && <Button size="sm" onClick={() => setExpanded([])}>{t("items.collapseAll")}</Button>}
        </ButtonRow>
      </PageToolbar>
      <div className="flex flex-col gap-6">
      {ids && (
        <div className="flex flex-wrap items-center gap-2">
          <Notice tone="info">{t("items.idsFilter", { count: ids.size })}</Notice>
          <Button size="sm" onClick={() => setIds(null)}>{t("items.idsClear")}</Button>
        </div>
      )}
      {rateLimit?.ends_at && <Notice tone="warn">{t("items.rateLimit", { state: t("items.ratePaused", { time: rateLimit.ends_at }) })}</Notice>}
      <CoordinatorCard />
      <div className="min-w-0">
      {queuedView ? (
        <Card title={t("queue.title")} count={queue.data?.queue.length}>
          {queue.isError ? <ErrorNote error={queue.error} /> : !queue.data || !items.data ? <Loading rows={4} label="loading.queue" onRetry={() => void Promise.all([queue.refetch(), items.refetch()])} /> : <QueueTable queue={queue.data.queue} items={itemsById} now={now} />}
        </Card>
      ) : (
        <Card>
          {items.isError ? <ErrorNote error={items.error} /> : !items.data ? <Loading rows={6} label="loading.items" onRetry={() => void items.refetch()} /> : rows.length === 0 && !state && !q.trim() && !ids ? (
            <EmptyState icon={ListTodo} title={t("items.emptyTitle")} description={t("items.emptyBody")} action={<Link href={`${BASE}tasks`} className={LINK_CLASS} onClick={(e) => { e.preventDefault(); toTasks(); }}>{t("items.emptyAction")}</Link>} chatExample={t("items.emptyExample")} />
          ) : tree ? (
            nodes.length === 0 ? <EmptyState title={t("items.noMatch")} /> : (
              <ItemsTree nodes={nodes} rows={rows} now={now} expanded={expanded} onExpanded={setExpanded} />
            )
          ) : (
            <ItemsTable items={ids ? rows.filter((r) => itemMatches(r, { ...filter, showClosed: true })) : items.data.items} now={now} label={t("items.label")} plugins={overview.data?.plugins} empty={t("items.noMatch")} />
          )}
        </Card>
      )}
      </div>
      </div>
    </>
  );
}
