import { CalendarClock, Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { API, type ActionKind, type ScheduleFields, type ScheduleRow, type ScheduleRunRow, type ScheduleTemplate, type ScheduleVerb, type Session, isCheckPage, isPaused, postSchedule, useApi, useScheduleRuns, useScheduleTemplates, useSchedules } from "../api.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { CARD_GRID, Card, NewCard } from "../components/ui/card.js";
import { type Column, DataTable } from "../components/ui/data-table.js";
import { OverflowMenu } from "../components/ui/menu.js";
import { EmptyState, Notice, PageToolbar } from "../components/ui/notice.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { Switch } from "../components/ui/switch.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { plainError } from "../api/item-commands.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { SCHEDULE_ACTOR } from "./activity/page.js";
import { DeleteScheduleDialog, ScheduleDialog, newScheduleId } from "./schedules/form.js";
import { RunOutput } from "./schedules/output.js";
import { ScheduleDetail, capText, nextText, shortWhen, summaryOf, tokenCapText, when } from "./schedules/detail.js";
import { repeatsText } from "../lib/repeats.js";
import { ACTION_TEXT, OUTCOME_TEXT, STATE_TEXT } from "./schedules/labels.js";

// The Schedules tab of the Calendar page (design 09-dashboard-schedules, over 08-schedules): one fact Card per schedule in
// a grid, read through GET /api/v1/schedules, Check a page schedules too, then a New schedule tile. Repeats reads in plain
// words through the shared formatter (lib/repeats.ts); an On each merge schedule's Repeats and Next run say On each merge,
// a paused schedule's Next run says Paused. Each Card's Switch is on while the schedule is not paused (a Check a page one's
// `paused` flag; for any other, pause clears the next run), and calls enable with the new state; its "⋯" menu holds Run now (off while
// paused or on each merge), Edit, Pause or Resume, a separator and Delete (danger). Delete, there or in the detail Card's
// title row, asks in a danger Dialog; once it is gone the list rereads, the detail Card closes and the focus goes to the list.
// Each Card has one muted line under its title saying what the schedule does (schedules/detail.tsx). Pressing a Card's title
// (Card's `select`) marks the Card as current and shows a detail Card (what it does, its settings, its last and next run)
// above its runs (GET /api/v1/schedules/runs). New schedule, the page's one primary action, the tile and Edit open one Dialog
// (schedules/form.tsx). With no schedule, three ready-made ones (GET /api/v1/schedules/templates) open it filled in. The
// toolbar row holds the Calendar | Schedules switch (`switcher`, from the Calendar page), then on the right the Activity link
// and New schedule; the page's heading is the Calendar's. A refusal shows in a Notice above the Cards. The detail and Runs
// Cards follow the grid as siblings, spaced by the Card's own top margin as on the other pages (no flex gap).

const stateOf = (s: ScheduleRow) => (isPaused(s) ? "paused" : s.running_since !== null ? "running" : "waiting");

/** The writes the page sends, with the one error they share and a reread after each. */
function useScheduleWrites() {
  const client = useQueryClient();
  const token = useApi<Session>(API.session, false).data?.csrf_token ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const write = async (verb: ScheduleVerb, id: string, fields?: ScheduleFields): Promise<boolean> => {
    if (token === null || busy) return false;
    setBusy(true);
    setError(null);
    try {
      const r = await postSchedule(token, verb, id, fields);
      if (!r.ok) {
        setError(r.error);
        return false;
      }
      await client.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && q.queryKey[0].startsWith(API.schedules) });
      return true;
    } catch (err) {
      setError(plainError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { ready: token !== null, busy, error, setError, write };
}

type Writes = ReturnType<typeof useScheduleWrites>;
type Opener = HTMLElement | null;

function RunsTable({ id }: { id: string }) {
  const q = useScheduleRuns(id);
  if (q.isError) return <ErrorNote error={q.error} />;
  if (!q.data) return <Loading rows={2} label="loading.scheduleRuns" onRetry={() => void q.refetch()} />;
  const columns: Column<ScheduleRunRow>[] = [
    { key: "started", header: t("schedules.runs.started"), render: (r) => when(r.occurrence_at) },
    { key: "result", header: t("schedules.runs.result"), render: (r) => t(OUTCOME_TEXT[r.outcome]) },
    { key: "cost", header: t("schedules.runs.cost"), render: (r) => (r.cost_usd === undefined ? "" : `$${r.cost_usd.toFixed(4)}`) },
    { key: "transcript", header: "", render: (r) => (r.transcript ? <Link href={r.transcript} className={LINK_CLASS} aria-label={t("schedules.runs.transcriptFor", { at: r.occurrence_at })}>{t("schedules.runs.transcript")}</Link> : null) },
    { key: "output", header: t("schedules.runs.output"), render: (r) => <RunOutput output={r.output} />, className: "max-w-prose break-words" },
  ];
  return <DataTable columns={columns} rows={[...q.data.runs].reverse()} rowKey={(r) => r.occurrence_at} label={t("schedules.runs.label")} empty={t("schedules.runsEmpty")} />;
}

/** One schedule: its title selects it, its state, Switch and "⋯" menu at the end of the title row, and four facts. */
function ScheduleCard({ s, selected, onSelect, onEdit, onDelete, w }: {
  s: ScheduleRow; selected: boolean; onSelect: () => void; onEdit: (opener: Opener) => void; onDelete: (opener: Opener) => void; w: Writes;
}) {
  const state = stateOf(s);
  const summary = summaryOf(s);
  return (
    <Card
      title={s.title}
      select={{ selected, onSelect, label: t("schedules.select", { title: s.title }) }}
      description={<p data-summary title={summary} className="truncate text-text-2">{summary}</p>}
      badge={<Badge level={state}>{t(STATE_TEXT[state])}</Badge>}
      action={
        <>
          <Switch checked={!isPaused(s)} disabled={!w.ready || w.busy} aria-label={t("schedules.switch", { title: s.title })} onCheckedChange={(on) => void w.write("enable", s.id, { enabled: on })} />
          <OverflowMenu
            label={t("schedules.more", { title: s.title })}
            items={[
              { label: t("schedules.runNow"), icon: Play, action: "schedule run", disabled: isPaused(s) || s.trigger === "merge" || !w.ready, onSelect: () => void w.write("run", s.id) },
              { label: t("schedules.edit"), icon: Pencil, action: "schedule edit", disabled: !w.ready, onSelect: () => onEdit(document.activeElement as Opener) },
              isPaused(s)
                ? { label: t("schedules.resume"), icon: Play, action: "schedule resume", disabled: !w.ready, onSelect: () => void w.write("enable", s.id, { enabled: true }) }
                : { label: t("schedules.pause"), icon: Pause, action: "schedule pause", disabled: !w.ready, onSelect: () => void w.write("enable", s.id, { enabled: false }) },
              { separator: true },
              { label: t("schedules.delete"), icon: Trash2, danger: true, action: "schedule delete", disabled: !w.ready, onSelect: () => onDelete(document.activeElement as Opener) },
            ]}
          />
        </>
      }
      facts={[
        { key: "repeats", term: t("schedules.detail.repeats"), value: repeatsText(s.cadence) },
        { key: "next", term: t("schedules.detail.next"), value: nextText(s, shortWhen) },
        { key: "does", term: t("schedules.detail.action"), value: s.action === null ? t("schedules.actionNone") : t(ACTION_TEXT[s.action.kind]) },
        isCheckPage(s)
          ? { key: "cap", term: t("schedules.detail.runCap"), value: capText(s.run_cap_usd) }
          : { key: "cap", term: t("schedules.detail.tokenCap"), value: tokenCapText(s.token_cap) },
      ]}
    />
  );
}

/** No schedule yet: the line that says so, then the ready-made ones; Use opens New schedule filled in and stores nothing. */
function NoSchedules({ ready, onAdd, onUse }: { ready: boolean; onAdd: (opener: Opener) => void; onUse: (preset: ScheduleTemplate, opener: Opener) => void }) {
  const templates = useScheduleTemplates(true).data?.templates ?? [];
  return (
    <div className="space-y-4">
      <EmptyState
        icon={CalendarClock}
        title={t("schedules.empty")}
        description={t("schedules.emptyHelp")}
        action={<Button disabled={!ready} onClick={(e) => onAdd(e.currentTarget)}>{t("schedules.new")}</Button>}
        chatExample={t("schedules.emptyExample")}
      />
      <div className="grid gap-4 *:mt-0 lg:grid-cols-3">
        {templates.map((p) => (
          <Card
            key={p.title}
            title={p.title}
            description={<p className="text-sm text-pretty">{p.body}</p>}
            action={<Button size="sm" disabled={!ready} aria-label={t("schedules.templates.useLabel", { title: p.title })} onClick={(e) => onUse(p, e.currentTarget)}>{t("schedules.templates.use")}</Button>}
            facts={[
              { key: "repeats", term: t("schedules.detail.repeats"), value: repeatsText({ kind: p.cadence, spec: p.spec }) },
              { key: "does", term: t("schedules.detail.action"), value: t(p.action === "feedback" ? "schedules.templates.feedbackDoes" : ACTION_TEXT[p.action]) },
            ]}
          />
        ))}
      </div>
    </div>
  );
}

type FormState = { kind: "edit"; schedule: ScheduleRow | null; preset?: ScheduleTemplate } | { kind: "delete"; schedule: ScheduleRow };

/**
 * New schedule's Dialog on its own, for a page other than this tab (the Calendar tab's Agent filter): it adds the
 * schedule as the tab's New schedule does, its first Does `action`, and closes once it is stored.
 */
export function NewScheduleDialog({ action, returnFocusTo, onClose }: { action: ActionKind; returnFocusTo: RefObject<HTMLElement | null>; onClose: () => void }) {
  const taken = (useSchedules().data?.schedules ?? []).map((s) => s.id);
  const w = useScheduleWrites();
  return (
    <ScheduleDialog
      schedule={null}
      action={action}
      busy={w.busy}
      error={w.error}
      returnFocusTo={returnFocusTo}
      onSave={(fields) => w.write("add", newScheduleId(fields.title ?? "", taken), fields)}
      onClose={onClose}
    />
  );
}

/** The Schedules tab: its toolbar (starting with the Calendar page's `switcher`), the schedules' Cards, the detail Card and the runs Card. */
export function SchedulesTab({ switcher }: { switcher: ReactNode }) {
  const q = useSchedules();
  const w = useScheduleWrites();
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<Opener>(null);
  const list = useRef<HTMLElement>(null);
  // Set by a delete: once its Dialog is gone (which gives the focus back only to an opener still on the page), the list takes it.
  const [toList, setToList] = useState(false);
  useEffect(() => {
    if (!toList || form !== null) return;
    list.current?.focus({ preventScroll: true });
    setToList(false);
  }, [toList, form]);
  const rows = q.data?.schedules ?? [];
  const chosen = rows.find((s) => s.id === selected) ?? null;
  const close = () => {
    w.setError(null);
    setForm(null);
  };
  const open = (f: FormState, el: Opener) => {
    opener.current = el;
    w.setError(null);
    setForm(f);
  };
  const remove = (s: ScheduleRow) =>
    void w.write("delete", s.id).then((ok) => {
      if (!ok) return;
      if (selected === s.id) setSelected(null);
      setToList(true);
      close();
    });
  return (
    <>
      <PageToolbar>
        {switcher}
        <div className="ml-auto flex items-center gap-4">
          <Link href={`${BASE}health?tab=activity&actor=${SCHEDULE_ACTOR}`} className={LINK_CLASS}>{t("schedules.activityLink")}</Link>
          <Button ref={addButton} variant="primary" data-capture-open="new-schedule" disabled={!w.ready} onClick={() => open({ kind: "edit", schedule: null }, addButton.current)}>{t("schedules.new")}</Button>
        </div>
      </PageToolbar>
      {form?.kind === "delete" && (
        <DeleteScheduleDialog schedule={form.schedule} busy={w.busy} error={w.error} returnFocusTo={opener} onConfirm={() => remove(form.schedule)} onClose={close} />
      )}
      {form?.kind === "edit" && (
        <ScheduleDialog
          schedule={form.schedule}
          preset={form.preset}
          busy={w.busy}
          error={w.error}
          returnFocusTo={opener}
          onSave={(fields) => (form.schedule === null ? w.write("add", newScheduleId(fields.title ?? "", rows.map((s) => s.id)), fields) : w.write("edit", form.schedule.id, fields))}
          onClose={close}
        />
      )}
      <section ref={list} tabIndex={-1} aria-label={t("schedules.listLabel")} data-schedules-list className="space-y-4 outline-none">
        {form === null && w.error !== null && <Notice tone="bad">{w.error}</Notice>}
        {q.isError ? <ErrorNote error={q.error} /> : !q.data ? <Loading rows={3} label="loading.schedules" onRetry={() => void q.refetch()} /> : rows.length === 0 ? (
          <NoSchedules ready={w.ready} onAdd={(el) => open({ kind: "edit", schedule: null }, el)} onUse={(preset, el) => open({ kind: "edit", schedule: null, preset }, el)} />
        ) : (
          <div className={cn(CARD_GRID, "lg:auto-rows-fr")}>
            {rows.map((s) => (
              <ScheduleCard
                key={s.id}
                s={s}
                selected={s.id === selected}
                onSelect={() => setSelected(s.id)}
                onEdit={(el) => open({ kind: "edit", schedule: s }, el)}
                onDelete={(el) => open({ kind: "delete", schedule: s }, el)}
                w={w}
              />
            ))}
            <NewCard label={t("schedules.new")} disabled={!w.ready} onClick={(e) => open({ kind: "edit", schedule: null }, e.currentTarget)} />
          </div>
        )}
      </section>
      {chosen !== null && (
        <Card
          title={chosen.title}
          label={t("schedules.detail.label", { title: chosen.title })}
          action={
            <Button size="sm" variant="danger" data-action="schedule delete" aria-label={t("schedules.delete.label", { title: chosen.title })} disabled={!w.ready} onClick={(e) => open({ kind: "delete", schedule: chosen }, e.currentTarget)}>
              {t("schedules.delete")}
            </Button>
          }
        >
          <ScheduleDetail key={chosen.id} s={chosen} />
        </Card>
      )}
      <Card title={chosen === null ? t("schedules.runs.label") : t("schedules.runsTitle", { title: chosen.title })}>
        {chosen === null ? <p className="text-sm text-text-2">{t("schedules.runsPick")}</p> : <RunsTable key={chosen.id} id={chosen.id} />}
      </Card>
    </>
  );
}
