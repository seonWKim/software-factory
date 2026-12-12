import { useEffect, useId, useRef, useState } from "react";
import { API, type Session, type SettingRow, type SettingsView, type SettingsWrite, useApi } from "../../api.js";
import { Button } from "../../components/ui/button.js";
import { ButtonRow } from "../../components/ui/button-row.js";
import { DataTable } from "../../components/ui/data-table.js";
import { Field } from "../../components/ui/field.js";
import { Input } from "../../components/ui/input.js";
import { LINK_CLASS } from "../../components/ui/link-style.js";
import { KeyValue } from "../../components/ui/key-value.js";
import { Table } from "../../components/ui/parts.js";
import type { MessageKey } from "../../i18n/en.js";
import { t } from "../../i18n/index.js";
import { SETTINGS_INTRO } from "./rows.js";
import { duration } from "../../lib/format.js";
import { Link } from "../../nav.js";
import { BASE, itemPath } from "../../pages.js";
import { keyHelp, keyLabel, keyWhen } from "../../lib/key-label.js";
import { When, useNow } from "../common.js";
import { FileKeysSection, KeyNameDetails, Outcome, USE_PARAM, editableKeys, useWrite } from "../settings-file-keys.js";
import { Description, SettingsRow } from "../settings-row.js";
import { withNodes } from "../standing.js";
import { RawDetails } from "../display.js";
import { Editor, choiceLabel } from "./editor.js";
import { MODE_ANCHOR } from "./general.js";
import { ADVANCED_GROUPS, appliesKey, groupOf, keyRank } from "./advanced-groups.js";
import { SHORT_OBJECT, asObject, entries, modelSummary, stringOf, summaryOf } from "./values.js";
import { Disclosure } from "../../components/ui/disclosure.js";
import { Card, CardSection } from "../../components/ui/card.js";
import { Badge } from "../../components/ui/badge.js";
import { EmptyState } from "../../components/ui/notice.js";

const PR_ONLY_TITLE = t("settings.prOnlyTitle");
const SOURCE_TONE: Record<string, string> = { override: "needs_approval", file: "", default: "" };

/**
 * A setting value: a JSON object as one `key → value` line per entry (behind a summary of its keys when it has more
 * than SHORT_OBJECT entries, so a long value never makes its row tall), anything else as its text.
 */
function JsonValue({ text }: { text: string }) {
  const obj = asObject(text);
  if (obj === null || Object.keys(obj).length === 0) return <span className="text-xs wrap-anywhere">{text}</span>;
  const list = <KeyValue data-entries items={entries(obj).map(([k, v]) => ({ key: k, term: k, value: v, code: true }))} className="gap-x-2" />;
  if (entries(obj).length <= SHORT_OBJECT) return list;
  return (
    <Disclosure summary={summaryOf(obj)}>
      <div className="mt-1">{list}</div>
    </Disclosure>
  );
}

/** The Reset button; its owner holds the write, so the outcome outlives the button (it unmounts once the key stops being an override). */
function ResetButton({ label, busy, onReset, learned = false }: { label: string; busy: boolean; onReset: () => void; learned?: boolean }) {
  return (
    <Button variant="secondary" disabled={busy} aria-label={t(learned ? "settings.resetLearnedLabel" : "settings.resetLabel", { label })} onClick={onReset}>
      {learned ? t("settings.resetLearned") : t("settings.reset")}
    </Button>
  );
}

/** A millisecond key's value as a duration with its unit ("1h 30m"), under its field; nothing for other keys. */
function Duration({ settingKey, value }: { settingKey: string; value: string }) {
  if (!settingKey.endsWith("_ms") || !/^\d+$/.test(value.trim())) return null;
  return <p data-duration className="mt-1 text-xs tabular-nums text-text-2">{duration(Number(value))}</p>;
}

/** A file value or default as text: a millisecond key as its duration ("30m"), a blank or empty-string value as "empty". */
function shownValue(settingKey: string, text: string): string {
  if (stringOf(text).trim() === "") return t("settings.empty");
  return settingKey.endsWith("_ms") && /^\d+$/.test(text.trim()) ? duration(Number(text)) : text;
}

/** A learned value as GET /api/v1/settings returns it; `source` is the layer in force for its project ("learned" while it is). */
interface LearnedValue {
  project: string;
  value: string;
  source: string;
  /** The failed runs it was learned from, each with its item; null when the item is no longer stored. */
  evidence_runs: { run_id: string; item: { id: string; title: string } | null }[];
  set_at: string;
}

/** The layer that keeps a learned value out, in plain words: the project's own value, the config file's, or the built-in one. */
const LAYER_WORD: Readonly<Record<string, MessageKey>> = { project: "settings.layerProject", defaults: "settings.layerConfig", "built-in": "settings.layerGlobal" };

/**
 * The configured project's learned value of a key (design 09-dashboard-settings): whether it is in force, what the
 * factory set it to, after how many failed runs and when; the runs' items, the run IDs behind Details; and its reset.
 */
export function LearnedLayer({ row, learned, view }: { row: SettingRow; learned: LearnedValue; view: SettingsView }) {
  const now = useNow();
  const label = t("settings.keyFor", { key: keyLabel(row.key), project: view.repo });
  const runs = learned.evidence_runs;
  const inForce = learned.source === "learned";
  const { busy, error, done, write } = useWrite(view.csrf_token);
  // A learned reset is POST { ..., learned: true }: the server runs `factory settings reset --learned`.
  const reset = () => void write({ action: "reset", key: row.key, project: view.repo, learned: true } as SettingsWrite);
  const sentence: MessageKey = inForce ? (runs.length > 0 ? "settings.learned" : "settings.learnedNoRuns") : runs.length > 0 ? "settings.ignoredTighter" : "settings.ignoredNoRuns";
  return (
    <div data-learned className="mt-2 flex flex-wrap items-start gap-2">
      <div className="min-w-0 text-xs text-text-2">
        <div className="flex items-baseline gap-2">
          <span className="shrink-0"><Badge level={inForce ? "needs_approval" : undefined}>{t(inForce ? "settings.inForce" : "settings.notInForce")}</Badge></span>
          <p className="min-w-0 text-pretty">
            {withNodes(
              sentence,
              { value: <span data-raw className="font-mono wrap-anywhere">{learned.value}</span> },
              { runs: t(runs.length === 1 ? "settings.fromRunOne" : "settings.fromRunMany", { count: runs.length }), source: t(LAYER_WORD[learned.source] ?? "settings.layerGlobal") },
            )}{" "}
            <span className="tabular-nums"><When at={learned.set_at} now={now} label="settings.setAgo" /></span>
          </p>
        </div>
        {runs.length > 0 && (
          <Disclosure summary={t("settings.learnedRuns")}>
            <ul>
              {runs.map((r) => (
                <li key={r.run_id}>
                  {r.item ? <Link data-raw href={itemPath(r.item.id)} className={`${LINK_CLASS} wrap-anywhere`}>{r.item.title}</Link> : t("settings.learnedRunGone")}
                </li>
              ))}
            </ul>
            <Disclosure lazy summary={t("settings.details")}>
              <ul data-raw className="font-mono break-all">
                {runs.map((r) => (
                  <li key={r.run_id}>{r.run_id}</li>
                ))}
              </ul>
            </Disclosure>
          </Disclosure>
        )}
      </div>
      <div>
        <ResetButton label={label} busy={busy} onReset={reset} learned />
        <Outcome error={error} done={done} />
      </div>
    </div>
  );
}

/** The keys a section of their own edits (Notices, Calendar); their table rows point there instead of a generic editor that does not fit. */
const SECTION_KEYS: Readonly<Record<string, MessageKey>> = { notice_kinds: "settings.editUnderNotices", quiet_hours: "settings.editUnderNotices", calendar: "settings.editUnderCalendar" };

/** Keys set only on General's Auto mode card (design 09-dashboard-settings): their row is one link there, no control. */
const ON_GENERAL: ReadonlySet<string> = new Set(["mode", "auto_merge_max_tier"]);

/** Where a key's value comes from, in plain words: changed on this page, the config file, or the built-in default. */
const SOURCE_WORD: Readonly<Record<string, MessageKey>> = { override: "settings.sourceChanged", file: "settings.sourceFile", default: "settings.sourceDefault" };

/** The "Changed" pill beside a value the page changed (an override), so the owner sees what Reset undoes. */
function Changed() {
  return <Badge level={SOURCE_TONE.override}>{t("settings.changedBadge")}</Badge>;
}

/** One row's Details: the key name, where its value comes from, the file's value and when a change applies. */
function KeyDetails({ row }: { row: SettingRow }) {
  return (
    <Disclosure data-details data-raw summary={t("settings.details")}>
      <KeyValue
        className="mt-2"
        items={[
          { key: "key", term: t("settings.detailKey"), value: <span className="font-mono">{row.key}</span> },
          { key: "source", term: t("settings.colSource"), value: <span data-source={row.source}>{SOURCE_WORD[row.source] ? t(SOURCE_WORD[row.source]!) : row.source}</span> },
          {
            key: "file",
            term: t("settings.colFileValue"),
            value:
              row.file_value !== null ? (
                <JsonValue text={shownValue(row.key, row.file_value)} />
              ) : (
                <span className="text-text-3">{withNodes("settings.default", { value: <JsonValue text={shownValue(row.key, row.default_value)} /> })}</span>
              ),
          },
          { key: "applies", term: t("settings.colAppliesAt"), value: <span className="text-text-2">{t(appliesKey(row.applies_at))}</span> },
        ]}
      />
      {row.key === "hold_policy" ? <p className="mt-2 text-text-2">{t("settings.holdApproveNote")}</p> : null}
    </Disclosure>
  );
}

/** The longest default shown in words beside a field; a longer list or any object is read under Details. */
const SHORT_DEFAULT = 40;

/** A key's built-in default as a short text ("5", "1h", "off", "none"), or null when it is an object or too long to read at a glance. */
function defaultText(row: SettingRow): string | null {
  let v: unknown;
  try {
    v = JSON.parse(row.default_value);
  } catch {
    return row.default_value;
  }
  if (v === null) return t("settings.valueNone");
  if (typeof v === "boolean") return t(v ? "settings.valueOn" : "settings.valueOff");
  if (typeof v === "string") return choiceLabel(row.key, v) ?? (v === "" ? t("settings.empty") : v);
  if (typeof v === "number") return shownValue(row.key, row.default_value);
  if (Array.isArray(v)) {
    const text = v.length === 0 ? t("settings.valueNone") : v.map(String).join(", ");
    return text.length <= SHORT_DEFAULT ? text : null;
  }
  return null;
}

/** One group's keys as table rows: one shared settings row per key; the Value cell holds the editors, the per-project layer and the learned value. */
function KeyRows({ rows, view, resets }: { rows: readonly SettingRow[]; view: SettingsView; resets: boolean }) {
  return rows.map((row) => <KeyRow key={row.key} row={row} view={view} resets={resets} />);
}

/** One key's row. It holds the global and the per-project reset writes, so a reset's confirmation shows in the value cell after the Reset button is gone. */
function KeyRow({ row, view, resets }: { row: SettingRow; view: SettingsView; resets: boolean }) {
  const global = useWrite(view.csrf_token);
  const project = useWrite(view.csrf_token);
  const changed = row.source === "override";
  return (
    <SettingsRow
      attrs={{ "data-key": row.key }}
      name={keyLabel(row.key)}
      badge={changed ? <Changed /> : undefined}
      description={keyHelp(row.key, row.description)}
      hint={keyWhen(row.key)}
      control={
        <>
          <ValueCell row={row} view={view} projectReset={project} />
          <Outcome error={global.error} done={global.done} />
        </>
      }
      details={<KeyDetails row={row} />}
      trailing={resets ? changed && <ResetButton label={keyLabel(row.key)} busy={global.busy} onReset={() => void global.write({ action: "reset", key: row.key })} /> : undefined}
    />
  );
}

/** One group's table; the Reset column shows only while some key in it is changed. */
function GroupTable({ title, rows, view }: { title: string; rows: readonly SettingRow[]; view: SettingsView }) {
  const resets = rows.some((row) => row.source === "override");
  const head = [t("settings.colKey"), t("settings.colValue"), t("settings.details"), ...(resets ? [t("settings.colReset")] : [])];
  return (
    <Table label={title} head={head}>
      <KeyRows rows={rows} view={view} resets={resets} />
    </Table>
  );
}

/**
 * The settable keys by goal (design 09-dashboard-settings, 2026-12-05): one Card per group with its one-line intro,
 * most used first; Internals last, its table behind a collapsed Disclosure. The toolbar's search matches a key's name,
 * label, help and hint across every group, Internals included and open while it is on; a group with no match is left out.
 */
function KeyGroups({ view, query }: { view: SettingsView; query: string }) {
  if (view.keys.length === 0) return <EmptyState title={t("settings.noKeys")} />;
  const needle = query.trim().toLowerCase();
  const matches = (row: SettingRow) => needle === "" || [row.key, keyLabel(row.key), keyHelp(row.key, row.description), keyWhen(row.key)].some((s) => s.toLowerCase().includes(needle));
  const inGroup = (id: string) => view.keys.filter((row) => groupOf(row.key) === id && matches(row)).sort((a, b) => keyRank(a.key) - keyRank(b.key));
  const shown = ADVANCED_GROUPS.map((g) => ({ ...g, rows: inGroup(g.id) })).filter((g) => g.rows.length > 0);
  if (shown.length === 0) return <p data-no-match className="text-sm text-text-2">{t("settings.noMatch", { query: query.trim() })}</p>;
  return shown.map((g) => (
    <Card key={g.id} title={t(g.title)} count={g.rows.length}>
      <div data-group={g.id}>
        <p className={SETTINGS_INTRO}>{t(g.intro)}</p>
        {g.id === "internals" && needle === "" ? (
          <Disclosure data-internals summary={t("settings.showInternals", { count: g.rows.length })}>
            <div className="mt-2">
              <GroupTable title={t(g.title)} rows={g.rows} view={view} />
            </div>
          </Disclosure>
        ) : (
          <GroupTable title={t(g.title)} rows={g.rows} view={view} />
        )}
      </div>
    </Card>
  ));
}

/** The model row's plain line: which class plans and which builds, and from which try the build moves up. */
function ModelSummary({ value }: { value: string }) {
  const text = modelSummary(value);
  return text === null ? null : <p data-model-summary className="mb-1 text-xs text-pretty text-text-2">{text}</p>;
}

/** The built-in default under a field ("Default: 5"), so the owner knows where Reset goes; nothing when it is too long to read at a glance. */
function DefaultLine({ row }: { row: SettingRow }) {
  const text = defaultText(row);
  if (text === null) return null;
  return <p data-default className="mt-1 text-xs text-pretty text-text-2">{withNodes("settings.defaultIs", { value: <span data-raw className="wrap-anywhere">{text}</span> })}</p>;
}

function ValueCell({ row, view, projectReset }: { row: SettingRow; view: SettingsView; projectReset: ReturnType<typeof useWrite> }) {
  const own = view.project === null ? undefined : row.projects.find((p) => p.project === view.project);
  const learned = view.project === null ? undefined : ((row as SettingRow & { learned?: LearnedValue[] }).learned ?? []).find((l) => l.project === view.project);
  const label = keyLabel(row.key);
  const projectLabel = t("settings.keyFor", { key: label, project: view.repo });
  if (ON_GENERAL.has(row.key)) return <Link href={`${BASE}settings?tab=general#${MODE_ANCHOR}`} className={LINK_CLASS}>{t("settings.setOnGeneral")}</Link>;
  return (
    <>
      {row.key === "model_by" && <ModelSummary value={row.value} />}
      {SECTION_KEYS[row.key] ? (
        <p className="text-xs text-pretty text-text-2">
          <span data-raw className="font-mono wrap-anywhere">{row.value}</span> · {t(SECTION_KEYS[row.key]!)}
        </p>
      ) : (
        <Editor row={row} label={label} value={row.value} token={view.csrf_token} />
      )}
      <Duration settingKey={row.key} value={row.value} />
      <DefaultLine row={row} />
      {row.key === "workers" && row.max !== undefined && (
        <>
          <p className="mt-1 text-xs text-text-2">
            {t(row.capped_at ? "settings.workersRangeCapped" : "settings.workersRange", { max: row.max, capped: row.capped_at ?? "" })}
          </p>
          <RawDetails><code>{"max_workers"}</code></RawDetails>
        </>
      )}
      {row.project_settable && (
        <div className="mt-2 border-t border-border pt-2">
          <p className="mb-1 text-xs text-text-2">
            {t("settings.forValue", { value: own ? own.value : t("settings.globalValue") })}
            {own?.source === "override" && <> <Changed /></>}
            {view.project === null && ` · ${t("settings.noProjectLabel")}`}
          </p>
          <div className="flex flex-wrap items-start gap-2">
            <Editor row={row} label={projectLabel} value={own?.value ?? row.value} token={view.csrf_token} project={view.repo} />
            {own?.source === "override" && <ResetButton label={projectLabel} busy={projectReset.busy} onReset={() => void projectReset.write({ action: "reset", key: row.key, project: view.repo })} />}
          </div>
          <Outcome error={projectReset.error} done={projectReset.done} />
          <Duration settingKey={row.key} value={own?.value ?? row.value} />
          {learned && <LearnedLayer row={row} learned={learned} view={view} />}
        </div>
      )}
    </>
  );
}

/**
 * The configured repo's project label (design 08-settings): the stored label, an Input and Save. Save sends the
 * `project-label` write, which the server refuses when the label is empty, holds whitespace, does not end with
 * `/owner/name` of the repo, or no project key is stored; the refusal shows under the field.
 */
function ProjectLabel({ view }: { view: SettingsView }) {
  const { busy, error, done, write } = useWrite(view.csrf_token);
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  const shown = draft ?? view.project ?? "";
  const save = async () => {
    if (await write({ action: "project-label", value: shown })) setDraft(null);
  };
  return (
    <form data-project-label className="flex max-w-xl flex-col items-start gap-2" onSubmit={(e) => (e.preventDefault(), void save())}>
      <Field label={t("settings.projectLabel")} htmlFor={id} help={t("settings.projectLabelHint", { repo: view.repo })} className="w-full">
        <Input id={id} aria-label={t("settings.projectLabelFor", { repo: view.repo })} className="w-full font-mono text-xs" value={shown} onChange={(e) => setDraft(e.target.value)} />
      </Field>
      <ButtonRow>
        <Button type="submit" variant="secondary" disabled={busy || draft === null} aria-label={t("settings.saveLabel", { label: t("settings.projectLabelFor", { repo: view.repo }) })}>
          {t("settings.save")}
        </Button>
      </ButtonRow>
      <Outcome error={error} done={done} />
    </form>
  );
}

/**
 * Who the buttons on item pages act for (design 09-dashboard-settings), the user ID and where it is set behind Details;
 * with `actor` null, which buttons are off and where to turn them on; no text until the session is read (undefined).
 * The item page's "Commands are off" notice links here (#page-commands); the link opens "Where settings live".
 */
export function PageCommands({ actor, source }: { actor: string | null | undefined; source: Session["actor_source"] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (window.location.hash === "#page-commands") ref.current?.scrollIntoView();
  }, []);
  return (
    <div id="page-commands" ref={ref} className="mt-6">
      <CardSection title={t("settings.commandsTitle")}>
        {actor === null && (
          <p className="text-sm text-pretty text-text-2">
            {withNodes("settings.cmdOff", { where: withNodes("settings.cmdWhere", { key: <code>{"ui.user_id"}</code>, file: <code>{"factory.config.json"}</code> }) })}
          </p>
        )}
        {actor && (
          <>
            <p className="text-sm text-pretty text-text-2">{t("settings.cmdActsAs", { name: t("person.you") })}</p>
            <Disclosure data-raw summary={t("settings.details")} className="mt-1">
              <p className="text-xs text-pretty text-text-2">
                {withNodes("settings.cmdDetails", { actor: <code className="wrap-anywhere">{actor}</code> }, { source: t(source === "config" ? "settings.sourceConfig" : "settings.sourceEnvironment") })}
              </p>
            </Disclosure>
          </>
        )}
      </CardSection>
    </div>
  );
}

/**
 * The search over the settable keys (name, label, help text). A page filter, so Settings renders it in its PageToolbar's
 * second row while the Advanced tab is open and passes the text to AdvancedTab.
 */
export function SettingsSearch({ value, onChange }: { value: string; onChange: (query: string) => void }) {
  return <Input type="search" aria-label={t("settings.search")} placeholder={t("settings.search")} className="w-full sm:max-w-sm" value={value} onChange={(e) => onChange(e.target.value)} />;
}

/** The address that opens "Where settings live" at once: a Plugins page `use=` link or the item page's `#page-commands` link. */
function linksIntoStorage(): boolean {
  return new URLSearchParams(window.location.search).has(USE_PARAM) || window.location.hash === "#page-commands";
}

/**
 * Where settings live (design 09-dashboard-settings, 2026-12-05): one secondary block at the bottom of Advanced. A plain
 * paragraph says where each kind of setting is kept; the More pages link; then, behind one Disclosure (open when a link
 * points into it), the project label, the config file's keys (a local branch, read only, a reviewed PR), the history of
 * changes, who the buttons on item pages act for and the changes not applied.
 */
function WhereSettingsLive({ view: v }: { view: SettingsView }) {
  const session = useApi<Session>(API.session, false);
  const now = useNow();
  const [open] = useState(linksIntoStorage);
  // The keys the typed form edits leave the PR-only table; the remaining keys change only by a reviewed PR.
  const editable = editableKeys(v);
  const prOnly = v.pr_only.filter((p) => !editable.has(p.key));
  return (
    <Card id="where-settings-live" title={t("settings.storageTitle")}>
      <p className={SETTINGS_INTRO}>{t("settings.storageIntro")}</p>
      <p className="mb-2 text-sm text-text-2">
        {t("settings.devTools")}{" "}
        <Link href={`${BASE}data`} className={LINK_CLASS}>{t("page.data")}</Link>
      </p>
      <Disclosure data-storage summary={t("settings.storageShow")} defaultOpen={open}>
        <div className="mt-2">
          <CardSection title={t("settings.projectLabel")}>
            <ProjectLabel view={v} />
          </CardSection>
          <FileKeysSection view={v} />
          <div data-pr-only className="mt-6">
            <CardSection title={PR_ONLY_TITLE} count={prOnly.length}>
              <p className={SETTINGS_INTRO}>
                {t("settings.prOnlyIntro")}
              </p>
              <DataTable
                label={PR_ONLY_TITLE}
                columns={[
                  {
                    key: "key",
                    header: t("settings.colKey"),
                    render: (p: SettingsView["pr_only"][number]) => (
                      <>
                        <span className="text-sm font-medium text-pretty">{keyLabel(p.key)}</span>
                        <Description text={p.description} />
                        <KeyNameDetails name={p.key} />
                      </>
                    ),
                  },
                ]}
                rows={prOnly}
                rowKey={(p) => p.key}
                empty={t("settings.noKeys")}
                dataKey
              />
            </CardSection>
          </div>
          <div className="mt-6">
            <CardSection title={t("settings.history")} count={v.history.length}>
              <DataTable
                label={t("settings.history")}
                columns={[
                  { key: "at", header: t("col.when"), className: "tabular-nums whitespace-nowrap", render: (c) => <When at={c.at} now={now} /> },
                  { key: "actor", header: t("settings.colWho"), className: "font-mono text-xs" },
                  { key: "key", header: t("settings.colKey"), className: "text-sm", render: (c) => `${keyLabel(c.key)}${c.project ? t("settings.forProject", { project: c.project }) : ""}` },
                  {
                    key: "change",
                    header: t("settings.colChange"),
                    className: "font-mono text-xs break-all",
                    render: (c) => (c.new_value === null ? t("settings.resetWas", { old: String(c.old_value) }) : t("settings.changed", { old: c.old_value ?? t("settings.noOverride"), new: c.new_value })),
                  },
                ]}
                rows={v.history}
                rowKey={(c) => String(c.seq)}
                empty={t("settings.noHistory")}
              />
            </CardSection>
          </div>
          <PageCommands actor={session.data?.actor} source={session.data?.actor_source ?? null} />
          {v.ignored.length > 0 && (
            <div data-ignored className="mt-6">
              <CardSection title={t("settings.ignoredOverrides")} count={v.ignored.length}>
                <ul className="space-y-1 text-sm">
                  {v.ignored.map((i, n) => (
                    <li key={n} className="text-pretty break-words">
                      {keyLabel(i.key)}
                      {i.project ? t("settings.forProject", { project: i.project }) : ""} = <code>{i.value}</code>: {i.reason}
                    </li>
                  ))}
                </ul>
              </CardSection>
            </div>
          )}
        </div>
      </Disclosure>
    </Card>
  );
}

/**
 * The Advanced tab: the settable keys in goal groups (narrowed by `query`, the toolbar's search), then Where settings
 * live, the secondary block with the config file's keys, the history, Commands and the changes not applied.
 */
export function AdvancedTab({ view: v, query }: { view: SettingsView; query: string }) {
  // A column of blocks at gap-6; `*:mt-0` drops each Card's own top margin here, so the gap is not doubled.
  return (
    <div className="flex flex-col gap-6 *:mt-0">
      <KeyGroups view={v} query={query} />
      <WhereSettingsLive view={v} />
    </div>
  );
}
