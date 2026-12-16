import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
  API, type ImportItem, type ImportResult, type ItemDetail, type McpStatus, type PluginsView, type SkillRef,
  postPackAdd, postPackApproval, postSettings, postSkillApply, postSkillRefresh, postSkillRemove, useApi,
} from "../api.js";
import { GRANT_RUN_KINDS } from "../../../src/shared/config-types.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { Clamp } from "../components/ui/clamp.js";
import { Button } from "../components/ui/button.js";
import { CopyButton } from "../components/ui/copy.js";
import { Dialog, ModalPanel, announceStatus } from "../components/ui/dialog.js";
import { Field } from "../components/ui/field.js";
import { Input } from "../components/ui/input.js";
import { type MenuItem, OverflowMenu, Tooltip } from "../components/ui/menu.js";
import { EMPTY_BOX, EmptyState, Notice, PageHeader, PageToolbar } from "../components/ui/notice.js";
import { cn } from "../lib/cn.js";
import { PathInput } from "../components/ui/path-input.js";
import { ErrorNote, Loading, type StoredFlags, useRefetchWhile } from "../components/ui/parts.js";
import { Tabs } from "../components/ui/tabs.js";
import { useUrlParam } from "../lib/url-param.js";
import type { MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { When, useNow } from "./common.js";
import { ModelsTab } from "./plugins-models.js";
import { SuggestionsTab } from "./suggestions.js";
import { skillName } from "./evals.js";
import { EvalsCard } from "./plugins-evals.js";
import { ImportDialog } from "./import-dialog.js";
import { MergeButton } from "./merge-button.js";
import { withNodes } from "./standing.js";
import { Badge } from "../components/ui/badge.js";
import { useEvalSuites } from "../api/evals.js";
import { BASE } from "../pages.js";
import { CustomizeGroups } from "../shell/customize-groups.js";
import { SecondColumn, useSecondColumn } from "../shell/sidebar.js";
import { CARD_GRID, Card } from "../components/ui/card.js";

// The Plugins page (design 09-dashboard-app, 2026-11-16): what the agents can use, in four tabs (MCP, Skills, Tools, Models),
// read from GET /api/v1/plugins, the rows `factory plugins list` prints. "Plugins" here are agent capabilities, never
// the factory's implementation plugins. A row of MCP, Skills and Tools is a compact fact Card, in two columns from `lg` up. The selected tab is the `tab` query parameter. Each tab has a search box over
// name and description, and Import and Add: above the list, or in the empty state when the tab has nothing.
// - Approve or Revoke, on every MCP server and pack tool row: POST /api/v1/packs/approvals, as `factory pack approve|revoke`.
// - Import (design 11-plugin-import): the four-step dialog of import-dialog.tsx, opened on Skills from the Skills tab and
//   on MCP servers from the MCP and Tools tabs (tools come from MCP servers). It reads GET /api/v1/plugins/import and
//   posts the selected items once to the capability plugins.import (POST /api/v1/plugins/import), as `factory plugins
//   import`. Without the page's token Import is off, titled plugins.cannotWrite, with no notice. When the POST answers,
//   the stored rows show on the tab at once, marked New, with a summary notice; the dialog stays open on its Done step.
// - The Skills tab lists the skill folders' skills and the imported ones, each with its source (Folder, Claude Code,
//   Codex); an imported one shows its SKILL.md path and, when its file is missing or changed, that state. A row with a
//   SKILL.md path has Evals, which opens the Evals content (plugins-evals.tsx) for that path in a modal panel; closing it
//   returns focus to that row's button. An imported row adds a ⋯ menu after it: Refresh (changed only) and Remove, which
//   asks first. Under its name a Card says its source, when it was used and by which roles (each only when there is one), then
//   its SKILL.md path (else the folder), cut in the middle, with the full value in a tooltip and a Copy button.
// - An action's notice (approve, revoke, add, import, skill refresh or remove, skill folder edit) shows on the tab it came from, in plain words;
//   changing tab clears it and the New marks, and the next action replaces both.
// - Add on MCP and Tools: a pack folder or one descriptor file (`add`), as `factory pack add`. Add on Skills, and
//   Remove on a skill folder: the skill folder list (`capabilities.skill_folders`) through the config file writer
//   (POST /api/v1/settings `edit-file`), which puts the change on a local branch; the page shows that item's Merge button.
// - The Tools tab also lists the tools of each approved imported MCP server, origin MCP (design 11-plugin-import,
//   phase 3): the read asks a worker to list them, so they appear on a later read; the page starts no server.
// - The Models tab (plugins-models.tsx) lists the provider entries: each agent runner or model provider with its model
//   per class, the roles it serves and its last use, read from GET /api/v1/settings/capabilities. It has no search box,
//   Import or Add.
// - The Suggestions tab (suggestions.tsx) is the former Suggestions page (design 09-dashboard-suggestions): its own
//   read, no search box.
// Buttons are off when the server cannot write from the page. Read once when the page opens (it reads stored
// transcripts for "last used"), and again after a write; never polled.

/** The tabs that list rows of the plugins read; Models has its own read (plugins-models.tsx). */
type ListTab = "mcp" | "skills" | "tools";
type Tab = ListTab | "models" | "suggestions";
const TABS: readonly { id: Tab; label: MessageKey }[] = [
  { id: "mcp", label: "plugins.tabMcp" },
  { id: "skills", label: "plugins.tabSkills" },
  { id: "suggestions", label: "plugins.tabSuggestions" },
  { id: "tools", label: "plugins.tabTools" },
  { id: "models", label: "plugins.tabModels" },
];

/** The config file key of the skill folder list (src/ui/plugins-api.ts SKILL_FOLDERS_KEY). */
const SKILL_FOLDERS_KEY = "capabilities.skill_folders";

/** The selected tab: the `tab` query parameter, MCP when it names no tab. */
function useTabParam(): [Tab, (tab: Tab) => void] {
  const [tab, choose] = useUrlParam("tab", (v) => TABS.some((x) => x.id === v));
  return [(tab ?? "mcp") as Tab, choose];
}

/** Rows whose name or description holds every word of the search, any case. */
function matching<Row extends { name: string; description: string | null }>(rows: readonly Row[], query: string): Row[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  return rows.filter((r) => {
    const text = `${r.name}\n${r.description ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/**
 * What the last write said: its lines, for a skill folder edit the filed item and its branch, and for an import the
 * keys of the rows it stored (freshKey), which the tab marks New.
 */
interface Report {
  ok: boolean;
  lines: string[];
  filed?: { item: string; branch: string };
  fresh?: ReadonlySet<string>;
}
type Reporter = (r: Report) => void;

/** After a write: the outcome on the tab it came from, and the list read again. */
function useReporter(tab: Tab, setReport: (r: { tab: Tab; report: Report } | null) => void): Reporter {
  const client = useQueryClient();
  return (r) => {
    setReport({ tab, report: r });
    if (r.ok) void client.invalidateQueries({ queryKey: [API.plugins] });
  };
}

/** The key a stored import marks a row with: an MCP server by name, a skill by its source and name. */
const freshKey = (kind: ImportItem["kind"], name: string, source?: string): string => (kind === "skill" ? `skill\n${source ?? ""}\n${name}` : `mcp_server\n${name}`);

/** The last import stored this row. */
const NewBadge = () => <span data-new=""><Badge level="running">{t("plugins.new")}</Badge></span>;

/** A row's description, clamped, or nothing. */
const about = (description: string | null) => description && <Clamp className="text-xs">{description}</Clamp>;

/** Two columns from `md`, not `lg`: dozens of short Cards, and a tablet has the room. */
const GRID = cn(CARD_GRID, "md:grid-cols-2");

const PATH_KEEP = { head: 14, tail: 26 } as const;

/** A path cut in the middle when long; the full value in a tooltip, with a Copy button beside it. From `xl` up it is
 *  one line; below it the path wraps anywhere, so Copy stays on the screen. A screen reader (and the row's
 *  text) gets the full path; the cut text is for the eye only. */
function PathText({ value }: { value: string }) {
  const long = value.length > PATH_KEEP.head + PATH_KEEP.tail + 1;
  const shown = long ? `${value.slice(0, PATH_KEEP.head)}…${value.slice(-PATH_KEEP.tail)}` : value;
  return (
    <span className="flex min-w-0 items-center gap-2 xl:whitespace-nowrap">
      <Tooltip text={value} align="start" className="min-w-0">
        <span tabIndex={0} className="min-w-0 font-mono text-xs break-all">
          {long ? <><span aria-hidden="true">{shown}</span><span className="sr-only">{value}</span></> : value}
        </span>
      </Tooltip>
      <CopyButton value={value} what={t("plugins.colPath")} />
    </span>
  );
}

const STATUS: Record<McpStatus, { label: MessageKey; level: string | undefined }> = {
  approved: { label: "plugins.statusApproved", level: "ready_to_merge" },
  waiting: { label: "plugins.statusWaiting", level: "needs_approval" },
  off: { label: "plugins.statusOff", level: undefined },
  missing: { label: "plugins.statusMissing", level: "stuck" },
};

const Status = ({ status }: { status: McpStatus }) => <Badge level={STATUS[status].level}>{t(STATUS[status].label)}</Badge>;

/** Approve, or Revoke once approved: one stored MCP server or pack tool. Off when the page cannot write. */
function ApproveButton({ token, kind, name, status, report }: { token: string | null; kind: "mcp_server" | "tool"; name: string; status: McpStatus; report: Reporter }) {
  const [busy, setBusy] = useState(false);
  const approved = status === "approved";
  const change = async () => {
    if (token === null) return;
    setBusy(true);
    const r = await postPackApproval(token, approved ? "revoke" : "approve", name, kind);
    setBusy(false);
    report(r.ok ? { ok: true, lines: [r.line] } : { ok: false, lines: [r.error] });
  };
  return (
    <Button size="sm" variant={approved ? "danger" : "secondary"} disabled={token === null || busy} title={token === null ? t("plugins.cannotWrite") : undefined} onClick={() => void change()}>
      {approved ? t("plugins.revoke") : t("plugins.approve")}
    </Button>
  );
}

/** A skill folder edit through the config file writer: the whole new list, on a new local branch. */
async function editFolders(token: string, folders: readonly string[], report: Reporter): Promise<string | null> {
  const r = await postSettings(token, { action: "edit-file", key: SKILL_FOLDERS_KEY, value: JSON.stringify(folders), confirm: false });
  if (!r.ok) return r.error;
  report({ ok: true, lines: r.lines, ...(r.filed ? { filed: r.filed } : {}) });
  return null;
}

/** The skill folder a picked path names: a folder as typed; for a skill file, the folder it is listed from. */
export function skillFolderOf(path: string): string {
  const p = path.trim().replace(/(.)\/+$/, "$1");
  if (!/\.md$/i.test(p) || !p.includes("/")) return p;
  const parent = p.slice(0, p.lastIndexOf("/")) || "/";
  // <folder>/<name>/SKILL.md is the skill <name> of <folder>; <folder>/<name>.md is listed from <folder> itself.
  return /\/SKILL\.md$/.test(p) && parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) || "/" : parent;
}

const SOURCE: Record<ImportItem["source"], MessageKey> = { claude: "plugins.sourceClaude", codex: "plugins.sourceCodex" };

/** Add: a path to a file or folder. On Skills it becomes a skill folder; on MCP and Tools it is a pack or one descriptor file. */
function AddDialog({ view, skills, report, onClose }: { view: PluginsView; skills: boolean; report: Reporter; onClose: () => void }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (path.trim() === "") return setError(t("plugins.pathEmpty"));
    setBusy(true);
    setError(null);
    let failed: string | null = null;
    if (skills) {
      const folder = skillFolderOf(path);
      const folders = view.skill_folders ?? [];
      failed = folders.includes(folder) ? t("plugins.folderListed", { folder }) : await editFolders(view.settings_token!, [...folders, folder], report);
    } else {
      const r = await postPackAdd(view.csrf_token!, path.trim());
      if (r.ok) report({ ok: !r.refused, lines: r.lines });
      else failed = r.error;
    }
    setBusy(false);
    if (failed !== null) return setError(failed);
    onClose();
  };
  return (
    <Dialog
      title={t(skills ? "plugins.addSkillTitle" : "plugins.addTitle")}
      consequence={t(skills ? "plugins.addSkillConsequence" : "plugins.addConsequence")}
      confirmLabel={t("plugins.add")}
      confirmDisabled={busy}
      error={error}
      onConfirm={() => void confirm()}
      onClose={onClose}
    >
      <Field label={t("plugins.path")} htmlFor="plugins-add-path">
        <PathInput token={view.csrf_token!} id="plugins-add-path" className="font-mono" value={path} onValueChange={setPath} />
      </Field>
    </Dialog>
  );
}

/** Import and Add for one tab, each opening its dialog. Off when the page cannot write what it would. */
function Actions({ view, tab, report }: { view: PluginsView; tab: ListTab; report: Reporter }) {
  const [open, setOpen] = useState<"import" | "add" | null>(null);
  const skills = tab === "skills";
  const canImport = view.csrf_token !== null;
  const canAdd = skills ? (view.settings_token ?? null) !== null : view.csrf_token !== null;
  const off = t("plugins.cannotWrite");
  // What the import stored shows on the tab at once (marked New), with a summary notice.
  const client = useQueryClient();
  const done = (results: readonly ImportResult[]) => {
    const stored = results.filter((x) => x.outcome === "stored");
    const failed = results.some((x) => x.outcome === "refused" || x.outcome === "not_found");
    const summary = t("plugins.importDone", { stored: stored.length, skipped: results.filter((x) => x.outcome === "already_added").length });
    report({ ok: !failed, lines: [summary], fresh: new Set(stored.map((x) => freshKey(x.kind, x.name, x.source))) });
    announceStatus(summary);
    void client.invalidateQueries({ queryKey: [API.plugins] });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" disabled={!canImport} title={canImport ? undefined : off} onClick={() => setOpen("import")}>{t("plugins.import")}</Button>
      <Button variant="secondary" disabled={!canAdd} title={canAdd ? undefined : off} onClick={() => setOpen("add")}>{t("plugins.add")}</Button>
      {open === "import" && view.csrf_token !== null && <ImportDialog start={skills ? "skills" : "mcp"} token={view.csrf_token} onDone={done} onClose={() => setOpen(null)} />}
      {open === "add" && <AddDialog view={view} skills={skills} report={report} onClose={() => setOpen(null)} />}
    </div>
  );
}

/**
 * A tab's list: Import and Add above its Cards, or, with nothing to list, in its empty state; a search that matched
 * nothing says so. Actions keeps one place in the tree either way, so an open Import dialog stays open when its import
 * fills an empty tab. A Card's row is as tall as its tallest Card, so opening one description moves no other row's Cards.
 */
function TabList<Row extends { name: string; description: string | null }>(
  { view, tab, label, report, query, rows, how, card }: { view: PluginsView; tab: ListTab; label: MessageKey; report: Reporter; query: string; rows: readonly Row[]; how: MessageKey; card: (row: Row) => ReactNode },
) {
  const empty = rows.length === 0;
  const shown = matching(rows, query);
  return (
    <section aria-label={t(label)}>
      <div data-tab-head className={empty ? cn(EMPTY_BOX, "gap-3") : "mb-4"}>
        {empty && <p className="text-sm text-pretty text-text-2">{t(how)}</p>}
        <Actions view={view} tab={tab} report={report} />
      </div>
      {!empty && (shown.length === 0 ? <EmptyState title={t("plugins.noMatch", { query: query.trim() })} /> : <div className={GRID}>{shown.map(card)}</div>)}
    </section>
  );
}

/** The rows the last import on this tab stored (freshKey); none after a tab change or another action. */
type Fresh = ReadonlySet<string> | undefined;

function McpTab({ view, query, report, fresh }: { view: PluginsView; query: string; report: Reporter; fresh: Fresh }) {
  return (
    <TabList view={view} tab="mcp" label="plugins.tabMcp" report={report} query={query} rows={view.mcp} how="plugins.emptyMcp"
      card={(r) => (
        <Card
          key={r.name}
          compact
          title={r.name}
          description={about(r.description)}
          badge={<>{fresh?.has(freshKey("mcp_server", r.name)) && <NewBadge />}<Status status={r.status} /></>}
          action={<ApproveButton token={view.csrf_token} kind="mcp_server" name={r.name} status={r.status} report={report} />}
          facts={[{ key: "source", term: t("plugins.colSource"), value: t("plugins.sourcePack") }]}
        />
      )} />
  );
}

/** The configured skill folders, each with Remove; an empty list when none is configured. */
function SkillFolders({ view, report }: { view: PluginsView; report: Reporter }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folders = view.skill_folders ?? [];
  const token = view.settings_token ?? null;
  const remove = async (folder: string) => {
    if (token === null) return;
    setBusy(folder);
    setError(null);
    setError(await editFolders(token, folders.filter((f) => f !== folder), report));
    setBusy(null);
  };
  return (
    <Card title={t("plugins.skillFolders")}>
      <ul aria-label={t("plugins.skillFolders")} className="flex flex-col gap-1">
        {folders.map((f) => (
          <li key={f} className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 font-mono text-xs wrap-anywhere">{f}</span>
            <Button size="sm" variant="danger" disabled={token === null || busy !== null} title={token === null ? t("plugins.cannotWrite") : undefined} aria-label={t("plugins.removeFolderLabel", { folder: f })} onClick={() => void remove(f)}>
              {t("plugins.removeFolder")}
            </Button>
          </li>
        ))}
      </ul>
      {folders.length === 0 && <p className="text-sm text-text-2">{t("plugins.noSkillFolder")}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-pretty break-words text-pill-bad-fg">{error}</p>}
    </Card>
  );
}

/** An imported skill's state when it is not offered to agents: its file is missing or changed since import. */
const SKILL_STATE: Record<"missing" | "changed", { badge: MessageKey; why: MessageKey }> = {
  missing: { badge: "plugins.statusMissing", why: "plugins.stateMissing" },
  changed: { badge: "plugins.statusChanged", why: "plugins.stateChanged" },
};

/** The run kinds and file patterns an imported skill applies to; empty lists when none is stored. */
type Applied = { run_kinds: readonly string[]; file_patterns: readonly string[] };

/** Where an imported skill applies: one Checkbox per run kind and the file patterns (comma separated). Saves through plugins.skills.apply; a server error stays in the dialog. */
function ApplyDialog({ token, name, skill, applied, report, onClose }: { token: string; name: string; skill: SkillRef; applied: Applied; report: (ok: boolean, lines: [string, ...string[]]) => void; onClose: () => void }) {
  const [kinds, setKinds] = useState<ReadonlySet<string>>(new Set(applied.run_kinds));
  const [patterns, setPatterns] = useState(applied.file_patterns.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    const list = patterns.split(",").map((p) => p.trim()).filter((p) => p !== "");
    const r = await postSkillApply(token, skill, GRANT_RUN_KINDS.filter((k) => kinds.has(k)), list);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    onClose();
    report(true, [t(r.result.outcome === "absent" ? "plugins.skillAbsent" : "plugins.skillApplied", { name })]);
  };
  return (
    <Dialog title={t("plugins.skillApplyTitle", { name })} consequence={t("plugins.skillApplyConsequence")} confirmLabel={t("plugins.skillApplySave")} confirmDisabled={busy} error={error} onConfirm={() => void save()} onClose={onClose}>
      <Field label={t("plugins.skillApplyKinds")}>
        <div className="flex flex-wrap gap-x-4">
          {GRANT_RUN_KINDS.map((k) => (
            <Checkbox key={k} checked={kinds.has(k)} onChange={(e) => setKinds((prev) => new Set(e.target.checked ? [...prev, k] : [...prev].filter((x) => x !== k)))}>{k}</Checkbox>
          ))}
        </div>
      </Field>
      <Field label={t("plugins.skillApplyFiles")} htmlFor="plugins-apply-files" help={t("plugins.skillApplyFilesHint")}>
        <Input id="plugins-apply-files" className="font-mono" value={patterns} onChange={(e) => setPatterns(e.target.value)} />
      </Field>
    </Dialog>
  );
}

/**
 * An imported skill's ⋯ menu: Refresh, only while its file differs from the stored one, and Remove, which asks first.
 * The outcome goes to the tab's notice, and to the status line too, since a row far down a long list is out of its sight.
 */
function SkillMenu({ token, name, skill, changed, applied, report }: { token: string | null; name: string; skill: SkillRef; changed: boolean; applied: Applied; report: Reporter }) {
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const said = (ok: boolean, lines: [string, ...string[]]) => {
    report({ ok, lines });
    announceStatus(lines[0]);
  };
  const refresh = async () => {
    if (token === null) return;
    setBusy(true);
    const r = await postSkillRefresh(token, skill);
    setBusy(false);
    if (!r.ok) said(false, [r.error]);
    else if (r.result.outcome === "refused") said(false, [t("plugins.skillRefused", { name }), r.result.line]);
    else said(true, [t(r.result.outcome === "current" ? "plugins.skillCurrent" : "plugins.skillRefreshed", { name })]);
  };
  const remove = async () => {
    if (token === null) return;
    setBusy(true);
    setError(null);
    const r = await postSkillRemove(token, skill);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setAsking(false);
    said(true, [t(r.result.outcome === "absent" ? "plugins.skillAbsent" : "plugins.skillRemoved", { name })]);
  };
  const off = token === null || busy;
  const items: MenuItem[] = [
    { label: t("plugins.skillApply"), icon: SlidersHorizontal, disabled: off, onSelect: () => setChoosing(true) },
    ...(changed ? [{ label: t("plugins.skillRefresh"), icon: RefreshCw, disabled: off, onSelect: () => void refresh() }] : []),
    { label: t("plugins.skillRemove"), icon: Trash2, danger: true, disabled: off, onSelect: () => (setError(null), setAsking(true)) },
  ];
  const menu = <OverflowMenu label={t("plugins.skillActions", { name })} items={items} />;
  return (
    <>
      {/* An item that is off takes no hover or focus, so the reason is the menu button's tooltip. */}
      {token === null ? <Tooltip text={t("plugins.cannotWrite")} align="end">{menu}</Tooltip> : menu}
      {choosing && <ApplyDialog token={token!} name={name} skill={skill} applied={applied} report={said} onClose={() => setChoosing(false)} />}
      {asking && (
        <Dialog
          title={t("plugins.skillRemoveTitle", { name })}
          consequence={t("plugins.skillRemoveConsequence")}
          confirmLabel={t("plugins.skillRemove")}
          confirmDisabled={busy}
          danger
          error={error}
          onConfirm={() => void remove()}
          onClose={() => setAsking(false)}
        >
          {/* Two sources can hold a skill of one name: the source and path say which one goes. */}
          <p className="text-xs text-text-2">{t(SOURCE[skill.source])} · <span data-raw className="font-mono wrap-anywhere">{skill.path}</span></p>
        </Dialog>
      )}
    </>
  );
}

function SkillsTab({ view, query, now, report, fresh }: { view: PluginsView; query: string; now: number; report: Reporter; fresh: Fresh }) {
  type Row = PluginsView["skills"][number];
  const suites = new Set(useEvalSuites().data?.skills ?? []);
  // The SKILL.md path whose Evals panel is open; none at first. `opener` is the row button that opened it, which gets focus back.
  const [evals, setEvals] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  /** The eval page of a row whose folder joined with its name is a suite's skill_ref. */
  const evalHref = (r: Row): string | undefined => {
    const key = `${r.folder}/${r.name}`;
    return suites.has(key) ? `${BASE}evals/${encodeURIComponent(key)}` : undefined;
  };
  const card = (r: Row) => {
    const state = r.state === "missing" || r.state === "changed" ? SKILL_STATE[r.state] : null;
    const isNew = r.source !== undefined && fresh?.has(freshKey("skill", r.name, r.source));
    return (
      <Card
        key={`${r.source ?? "folder"}\n${r.folder}\n${r.name}`}
        compact
        title={r.name}
        href={evalHref(r)}
        description={about(r.description)}
        badge={(isNew || state) && <>{isNew && <NewBadge />}{state && <Badge level="needs_you">{t(state.badge)}</Badge>}</>}
        action={
          <>
            <Button size="sm" disabled={r.path === undefined} title={r.path === undefined ? t("evals.noPath") : undefined} aria-label={t("evals.openLabel", { name: r.name })} data-capture-open="evals" onClick={(e) => {
              if (r.path === undefined) return;
              opener.current = e.currentTarget;
              setEvals(r.path);
            }}>
              {t("evals.open")}
            </Button>
            {r.source !== undefined && r.path !== undefined && <SkillMenu token={view.csrf_token} name={r.name} skill={{ source: r.source, path: r.path }} changed={r.state === "changed"} applied={{ run_kinds: r.run_kinds ?? [], file_patterns: r.file_patterns ?? [] }} report={report} />}
          </>
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs">
          <span data-skill-facts className="text-text-2">
            {t(r.source ? SOURCE[r.source] : "plugins.sourceFolder")}
            {r.last_used && <> · <When at={r.last_used} now={now} label="plugins.skillUsed" /></>}
            {r.roles.length > 0 && ` · ${t("plugins.skillRoles", { roles: r.roles.join(", ") })}`}
          </span>
          <PathText value={r.path ?? r.folder} />
        </div>
        {r.source !== undefined && (
          <p data-skill-applies className="mt-1 text-xs text-text-2">
            {t("plugins.skillAppliesLine", { kinds: (r.run_kinds ?? []).join(", ") || t("plugins.skillAppliesNone"), files: (r.file_patterns ?? []).join(", ") || t("plugins.skillAppliesNone") })}
          </p>
        )}
        {state && <p className="mt-1 text-xs text-pill-bad-fg">{t(state.why)}</p>}
      </Card>
    );
  };
  return (
    <>
      <TabList view={view} tab="skills" label="plugins.tabSkills" report={report} query={query} rows={view.skills} how="plugins.emptySkills" card={card} />
      {evals !== null && (
        <ModalPanel key={evals} title={t("evals.cardTitle", { name: skillName(evals) })} returnFocusTo={opener} onClose={() => setEvals(null)}>
          <EvalsCard path={evals} />
        </ModalPanel>
      )}
      <SkillFolders view={view} report={report} />
    </>
  );
}

/**
 * A tool row's origin label. `mcp`: a tool an approved imported MCP server listed (design 11-plugin-import, phase 3),
 * or that server's own row while it has none; its description names the server. No approve or revoke here.
 */
const ORIGIN: Record<string, MessageKey> = { broker: "plugins.originBroker", pack: "plugins.originPack", mcp: "plugins.tabMcp" };

function ToolsTab({ view, query, now, report }: { view: PluginsView; query: string; now: number; report: Reporter }) {
  type Row = PluginsView["tools"][number];
  const status = (r: Row): McpStatus | undefined => (r.origin === "pack" ? (view.tool_status?.[r.name] ?? "waiting") : undefined);
  return (
    <TabList view={view} tab="tools" label="plugins.tabTools" report={report} query={query} rows={view.tools} how="plugins.emptyTools"
      card={(r) => {
        const stored = status(r);
        return (
          <Card
            key={r.name}
            compact
            title={r.name}
            description={about(r.description)}
            badge={stored && <Status status={stored} />}
            action={stored && <ApproveButton token={view.csrf_token} kind="tool" name={r.name.replace(/^pack:tool:/, "")} status={stored} report={report} />}
            facts={[
              { key: "origin", term: t("plugins.colOrigin"), value: t(ORIGIN[r.origin] ?? "plugins.originBroker") },
              { key: "read_only", term: t("plugins.colReadOnly"), value: r.read_only ? t("plugins.readOnly") : t("plugins.writes") },
              { key: "roles", term: t("plugins.colRoles"), value: r.roles.length > 0 ? r.roles.join(", ") : t("plugins.noRole") },
              { key: "last_used", term: t("plugins.colLastUsed"), value: r.last_used ? <When at={r.last_used} now={now} /> : t("plugins.never") },
            ]}
          />
        );
      }} />
  );
}

/** A skill folder edit's filed item: its branch and its Merge button (the item API's merge readiness; a local merge). */
function Filed({ item, branch }: { item: string; branch: string }) {
  const detail = useApi<ItemDetail>(API.item(item));
  const merge = detail.data?.item.merge ?? { enabled: false, reason: t("settings.file.checking") };
  return (
    <div data-filed={item} className="flex flex-wrap items-center gap-2 text-xs text-text-2">
      <span className="text-pretty break-words">{withNodes("settings.file.filed", { branch: <code className="font-mono">{branch}</code> })}</span>
      <MergeButton id={item} source="local" merge={merge} />
    </div>
  );
}

export function PluginsPage() {
  const now = useNow();
  const [tab, setTab] = useTabParam();
  const [query, setQuery] = useState("");
  // The last action's notice, with the tab it came from: shown only there, and cleared by a tab change.
  const [last, setLast] = useState<{ tab: Tab; report: Report } | null>(null);
  const report = useReporter(tab, setLast);
  const outcome = last?.tab === tab ? last.report : null;
  const fresh = outcome?.fresh;
  // The server answers from its stored listing (design 09-dashboard-settings, 2026-11-19): pending before the first
  // listing ends, failed with none good, refreshing while a newer one runs; the page reads again each second meanwhile.
  const q = useApi<PluginsView & StoredFlags>(API.plugins, false);
  useRefetchWhile(Boolean(q.data?.pending || q.data?.refreshing), q.refetch);
  const listed = q.data && !q.data.pending && !q.data.failed ? q.data : null;
  const choose = (next: Tab) => {
    setQuery("");
    setLast(null);
    setTab(next);
  };
  // The page keeps its own tabs beside the column: Suggestions is a tab, not a row.
  const column = useSecondColumn();
  return (
    <>
      {column && <SecondColumn column={column} page={t("page.plugins")}><CustomizeGroups current={`plugins?tab=${tab}`} /></SecondColumn>}
      <PageHeader title={t("page.plugins")} description={t("plugins.intro")} />
      <PageToolbar tabs={<Tabs label={t("plugins.tabs")} options={TABS.map((x) => ({ id: x.id, label: t(x.label) }))} value={tab} onChange={choose} />}>
        {tab !== "models" && tab !== "suggestions" && <Input type="search" aria-label={t("plugins.search")} placeholder={t("plugins.search")} className="w-full sm:max-w-sm" value={query} onChange={(e) => setQuery(e.target.value)} />}
      </PageToolbar>
      <div className="flex flex-col gap-3">
        {outcome && (
          <Notice tone={outcome.ok ? "ok" : "bad"}>
            {outcome.lines.map((l, i) => <span key={i} className="block break-words">{l}</span>)}
          </Notice>
        )}
        {outcome?.filed && <Filed item={outcome.filed.item} branch={outcome.filed.branch} />}
        {tab === "models" ? (
          <ModelsTab />
        ) : tab === "suggestions" ? (
          <SuggestionsTab />
        ) : q.isError ? (
          <ErrorNote error={q.error} onRetry={() => void q.refetch()} />
        ) : q.data?.failed ? (
          <ErrorNote error={new Error(t("loading.listFailed", { label: t("loading.plugins") }))} onRetry={() => void q.refetch()} />
        ) : !listed ? (
          <Loading rows={3} label="loading.plugins" onRetry={() => void q.refetch()} />
        ) : (
          <>
            <p className="text-xs text-text-2"><When at={listed.as_of} now={now} label="plugins.asOf" /></p>
            {tab === "mcp" ? (
              <McpTab view={listed} query={query} report={report} fresh={fresh} />
            ) : tab === "skills" ? (
              <SkillsTab view={listed} query={query} now={now} report={report} fresh={fresh} />
            ) : (
              <ToolsTab view={listed} query={query} now={now} report={report} />
            )}
          </>
        )}
      </div>
    </>
  );
}
