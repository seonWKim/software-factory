import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { API, type ImportItem, type ImportResult, type Session, getPluginsImport, postPluginsImport, useApi } from "../api.js";
import { type SetupStateOutput, setupState, setupStep } from "../api/generated.js";
import { BrandMark } from "../components/ui/brand.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { CARD_TITLE, SUB_TITLE } from "../components/ui/card.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { ModalPanel } from "../components/ui/dialog.js";
import { Notice } from "../components/ui/notice.js";
import { ErrorNote, LIST_BOX, Loading } from "../components/ui/parts.js";
import { StatTile } from "../components/ui/stat-tile.js";
import type { MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";

// The import dialog (design 11-plugin-import): four steps over GET /api/v1/plugins/import and POST /api/v1/plugins/import.
// 1 Skills and 2 MCP servers each show one row per source (Claude Code, Codex) with the items found there that are not
// imported yet and not refused; selecting a row selects them all. 3 Review posts every selected item in one request;
// 4 Done counts the results; 5 lists the non-secret steps of `factory setup` (setup.state, run one by one with setup.step;
// secret steps stay in the terminal). It is opened from the Plugins tabs and from Settings › General, and by itself once
// on first run (FirstRunImport).

type Step = 1 | 2 | 3 | 4 | 5;
type Kind = ImportItem["kind"];
type Source = ImportItem["source"];

const SOURCES: readonly Source[] = ["claude", "codex"];
const SOURCE_NAME: Record<Source, MessageKey> = { claude: "plugins.sourceClaude", codex: "plugins.sourceCodex" };
const STEPS = {
  1: { kind: "skill", kindName: "plugins.importKindSkills", title: "plugins.importSkillsTitle", line: "plugins.importSkillsLine" },
  2: { kind: "mcp_server", kindName: "plugins.importKindMcp", title: "plugins.importMcpTitle", line: "plugins.importMcpLine" },
} as const;

const rowKey = (kind: Kind, source: Source) => `${kind}\n${source}`;
const importable = (i: ImportItem) => !i.imported && i.refused.length === 0;

/** The step's name for the counter and the heading of the last two steps. */
const FINAL: Record<3 | 4 | 5, { title: MessageKey; line: MessageKey }> = {
  3: { title: "plugins.importReviewTitle", line: "plugins.importReviewLine" },
  4: { title: "plugins.importDoneTitle", line: "plugins.importDoneLine" },
  5: { title: "import.setupTitle", line: "import.setupLine" },
};

const SETUP_KEY = ["setup.state"];

/** Step 5: each non-secret setup step with its Run button; a step the progress record names is marked done. */
function SetupSteps({ token }: { token: string }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: SETUP_KEY, queryFn: () => setupState({}), staleTime: 0, gcTime: 0 });
  const [running, setRunning] = useState<string | null>(null);
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  if (q.isError) return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-text-2">{t("import.loading")}</p>;
  const steps = q.data.steps.filter((s) => !s.secret);
  if (steps.length === 0) return <p className="text-sm">{t("import.setupNone")}</p>;
  const run = async (name: string) => {
    setRunning(name);
    const r = await setupStep(token, { name });
    setRunning(null);
    const v = r.value;
    setNotes((n) => ({ ...n, [name]: r.ok && v.ok ? "" : t("import.failed", { line: v.error ?? v.line ?? "" }) }));
    if (r.ok && v.ok) client.setQueryData<SetupStateOutput>(SETUP_KEY, (old) => (old ? { ...old, done: v.done } : old));
  };
  return (
    <ul className={`divide-y divide-border ${LIST_BOX}`}>
      {steps.map((s) => {
        const done = q.data.done.includes(s.name);
        return (
          <li key={s.name} data-setup-step={s.name} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="flex min-w-0 flex-col">
              <span>{s.title}</span>
              <span className="text-xs text-text-2">{s.why}</span>
              {notes[s.name] && <span className="text-xs text-bad">{notes[s.name]}</span>}
            </span>
            {done ? (
              <span className="text-sm text-text-2">{t("import.done")}</span>
            ) : (
              <Button variant="ghost" disabled={running !== null} onClick={() => void run(s.name)}>{t("import.run", { title: s.title })}</Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One row of a step: the items of one kind found in one source. */
function SourceRow({ kind, source, items, checked, busy, onToggle }: { kind: (typeof STEPS)[1 | 2]; source: Source; items: readonly ImportItem[]; checked: boolean; busy: boolean; onToggle: () => void }) {
  const count = items.filter(importable).length;
  const settled = items.every((i) => i.imported);
  return (
    <li data-import-row={`${kind.kind}:${source}`} className="px-3 py-2">
      <Checkbox checked={settled || checked} disabled={busy || settled || count === 0} onChange={onToggle}>
        <span className="flex min-w-0 flex-col">
          <span>{t("plugins.importRow", { kind: t(kind.kindName), n: count })}</span>
          <span className="text-xs text-text-2">{t(SOURCE_NAME[source])}</span>
        </span>
      </Checkbox>
    </li>
  );
}

/** The panel at the left: the mark, the wordmark and the safety line. */
function Panel() {
  return (
    <div className="flex shrink-0 flex-col gap-3 border-b border-border pb-4 sm:w-44 sm:border-r sm:border-b-0 sm:pr-4 sm:pb-0">
      <div className="flex items-center gap-2">
        <BrandMark className="size-6" />
        <span className="font-semibold">{t("app.name")}</span>
      </div>
      <p className="text-xs text-pretty text-text-2">{t("plugins.importPanel")}</p>
    </div>
  );
}

/** The counts of the last import: Added (stored and updated), Already here, Skipped (refused and not found). */
function Tiles({ results }: { results: readonly ImportResult[] }) {
  const count = (...o: string[]) => results.filter((r) => o.includes(r.outcome)).length;
  return (
    <dl className="grid grid-cols-3 gap-3">
        <StatTile data-import-tile="added" label={t("plugins.importAdded")} value={count("stored", "updated")} />
        <StatTile data-import-tile="already" label={t("plugins.importAlready")} value={count("already_added")} />
        <StatTile data-import-tile="skipped" label={t("plugins.importSkipped")} value={count("refused", "not_found")} />
    </dl>
  );
}

/**
 * The import dialog. `start` is the step it opens on; `onDone` receives the POST's results once they are in, and the
 * dialog stays open on its last step until Close.
 */
export function ImportDialog({ start, token, onDone, onClose }: { start: "skills" | "mcp"; token: string; onDone: (results: readonly ImportResult[]) => void; onClose: () => void }) {
  // Read each time the dialog opens: the configs can change between opens.
  const q = useQuery({ queryKey: [API.pluginsImport], queryFn: () => getPluginsImport(token), staleTime: 0, gcTime: 0 });
  const [step, setStep] = useState<Step>(start === "skills" ? 1 : 2);
  const [rows, setRows] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<readonly ImportResult[]>([]);
  const found = q.data?.items ?? [];
  const selected = found.filter((i) => importable(i) && rows.has(rowKey(i.kind, i.source)));
  const refused = found.filter((i) => i.refused.length > 0);
  const current = step === 1 || step === 2 ? STEPS[step] : null;

  const toggle = (key: string) => {
    const next = new Set(rows);
    if (!next.delete(key)) next.add(key);
    setRows(next);
  };
  const skip = () => {
    if (current === null) return;
    setRows(new Set([...rows].filter((k) => !k.startsWith(`${current.kind}\n`))));
    setStep((step + 1) as Step);
  };
  const post = async () => {
    setBusy(true);
    setError(null);
    const r = await postPluginsImport(token, selected);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setResults(r.results);
    setStep(4);
    onDone(r.results);
  };

  const head = current ?? FINAL[step as 3 | 4 | 5];
  const body = () => {
    if (step === 3) {
      return (
        <>
          <Notice tone="ok">{t("plugins.importSafe")}</Notice>
          <p className="text-sm">{t("plugins.importSelected", { n: selected.length })}</p>
          {refused.length > 0 && (
            <section className="flex flex-col gap-1">
              <h3 className={SUB_TITLE}>{t("plugins.importNotBrought")}</h3>
              <ul className="flex flex-col gap-1 text-xs text-text-2">
                {refused.map((i) => (
                  <li key={`${i.kind}\n${i.source}\n${i.name}`} className="text-pretty wrap-anywhere">
                    {i.name} · {t(SOURCE_NAME[i.source])} · {t("plugins.importRefused", { rules: i.refused.join(", ") })}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {error !== null && <Notice tone="bad">{error}</Notice>}
        </>
      );
    }
    if (step === 4) return <Tiles results={results} />;
    if (step === 5) return <SetupSteps token={token} />;
    if (q.isError) return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
    if (!q.data) return <Loading rows={2} label="loading.pluginsImport" onRetry={() => void q.refetch()} />;
    const shown = SOURCES.filter((s) => found.some((i) => i.kind === current!.kind && i.source === s));
    return (
      <>
        {q.data.errors.map((e) => (
          <Notice key={e.source} tone="warn">
            {e.message}
          </Notice>
        ))}
        {shown.length === 0 ? (
          <p className="text-sm text-pretty">{t("plugins.importNone")}</p>
        ) : (
          <ul className={`divide-y divide-border ${LIST_BOX}`}>
            {shown.map((s) => (
              <SourceRow
                key={s}
                kind={current!}
                source={s}
                items={found.filter((i) => i.kind === current!.kind && i.source === s)}
                checked={rows.has(rowKey(current!.kind, s))}
                busy={busy}
                onToggle={() => toggle(rowKey(current!.kind, s))}
              />
            ))}
          </ul>
        )}
      </>
    );
  };

  const footer =
    step >= 4 ? (
      <ButtonRow className="justify-end">
        {step === 4 && <Button variant="ghost" onClick={() => setStep(5)}>{t("import.next")}</Button>}
        <Button variant="primary" onClick={onClose}>{t("plugins.close")}</Button>
      </ButtonRow>
    ) : (
      <ButtonRow className="justify-end">
        {step > 1 && <Button variant="ghost" disabled={busy} onClick={() => setStep((step - 1) as Step)}>{t("plugins.importBack")}</Button>}
        {current !== null && <Button variant="ghost" onClick={skip}>{t("plugins.importSkip")}</Button>}
        <Button
          variant="primary"
          disabled={busy || (step === 3 && selected.length === 0) || (current !== null && !q.data)}
          onClick={() => (step === 3 ? void post() : setStep((step + 1) as Step))}
        >
          {busy ? t("plugins.importing") : t("plugins.importContinue")}
        </Button>
      </ButtonRow>
    );

  return (
    <ModalPanel title={t("plugins.importTitle")} size="lg" onClose={onClose} footer={footer}>
      <div className="flex flex-col gap-4 sm:flex-row">
        <Panel />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <p className={SUB_TITLE}>{step === 5 ? t("import.step") : t("plugins.importStep", { n: step })}</p>
          <h2 className={CARD_TITLE}>{t(head.title)}</h2>
          <p className="text-sm text-pretty text-text-2">{t(head.line)}</p>
          {body()}
        </div>
      </div>
    </ModalPanel>
  );
}

/**
 * First run, derived from the store with no stored flag: no setup step is done and no import is stored. The dialog opens
 * once per page load; closing it, or doing either, ends the first run for the next load.
 */
export function FirstRunImport() {
  const session = useApi<Session>(API.session, false).data;
  const token = session?.csrf_token ?? "";
  const [closed, setClosed] = useState(false);
  const state = useQuery({ queryKey: SETUP_KEY, queryFn: () => setupState({}), staleTime: Infinity, enabled: token !== "" });
  const noStep = state.data !== undefined && state.data.done.length === 0;
  const imports = useQuery({ queryKey: [API.pluginsImport, "first-run"], queryFn: () => getPluginsImport(token), staleTime: Infinity, enabled: noStep });
  const first = noStep && imports.data !== undefined && !imports.data.items.some((i) => i.imported);
  if (closed || !first) return null;
  return <ImportDialog start="skills" token={token} onDone={() => undefined} onClose={() => setClosed(true)} />;
}
