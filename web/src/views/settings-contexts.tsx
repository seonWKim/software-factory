import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useApi } from "../api.js";
import { type ContextsListOutput, type ContextsSetInput, contextsSet } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { Dialog } from "../components/ui/dialog.js";
import { Field } from "../components/ui/field.js";
import { Input } from "../components/ui/input.js";
import { OverflowMenu } from "../components/ui/menu.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { SETTINGS_INTRO, SETTINGS_ROW, SETTINGS_ROWS } from "./settings/rows.js";

// The Settings page's Contexts section (design 08-contexts, 09-dashboard-settings), on the Integrations tab after
// Calendar: the folders the chat reads, from contexts.list (GET /api/v1/contexts). Each row shows the folder's name and
// path and a Checkbox for enabled; Remove sits in the row's OverflowMenu; "Add context", the page's one primary Button,
// opens a Dialog for a name and a path. Every change posts the whole list to contexts.set, which checks each folder
// first and saves nothing on a refusal: the refusal shows in the Dialog, or under the list for a row's change.
// In the macOS app the Dialog also has "Choose folder…" beside the Folder field: it asks the shell's native folder
// picker through window.gongbang.chooseFolder() (desktop/electron/macos/preload.cjs) and only fills the field. A plain
// browser tab has no bridge, so the button is not shown there and the field is typed.

declare global {
  interface Window {
    /** The macOS app's bridge (preload.cjs); absent in a plain browser tab. */
    gongbang?: { chooseFolder(): Promise<string | null> };
  }
}

const URL = "/api/v1/contexts";
type Row = ContextsListOutput["contexts"][number];
type Entry = ContextsSetInput["contexts"] extends (infer E)[] | null ? E : never;

const entries = (rows: readonly Row[]): Entry[] => rows.map(({ name, path, enabled }) => ({ name, path, enabled }));

export function ContextsSection({ token }: { token: string }) {
  const client = useQueryClient();
  const view = useApi<ContextsListOutput>(URL);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (view.isError) return <ErrorNote error={view.error} />;
  if (!view.data) return <Loading rows={1} label="loading.settings" onRetry={() => void view.refetch()} />;
  // A server without the capability (an older build) answers no list: the section shows none rather than failing.
  const rows = view.data.contexts ?? [];

  /** Posts the whole list; true when it was saved. */
  const save = async (next: Entry[]): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const r = await contextsSet(token, { contexts: next });
      if (!r.ok) {
        setError(r.value.error ?? t("settings.contextsFailed"));
        return false;
      }
      client.setQueryData([URL], r.value);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      id="contexts"
      title={t("settings.contextsTitle")}
      count={rows.length}
      action={<Button variant="primary" disabled={busy} onClick={() => (setError(null), setAdding(true))}>{t("settings.contextsAdd")}</Button>}
    >
      <p className={SETTINGS_INTRO}>{t(view.data.source === "settings" ? "settings.contextsHint" : "settings.contextsHintFile")}</p>
      {rows.length === 0 ? <p className="text-sm text-text-2">{t("settings.contextsNone")}</p> : (
        <ul className={SETTINGS_ROWS}>
          {rows.map((c) => (
            <li key={c.name} data-context={c.name} className={cn(SETTINGS_ROW, "flex items-center gap-2")}>
              <Checkbox
                checked={c.enabled}
                disabled={busy}
                onChange={(e) => void save(entries(rows).map((x) => (x.name === c.name ? { ...x, enabled: e.currentTarget.checked } : x)))}
                className="min-w-0 grow"
              >
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium">{c.name}</span>
                  <span className="truncate font-mono text-xs text-text-2" title={c.path}>{c.path}</span>
                  {c.on !== c.enabled && <span className="text-xs text-text-2">{t(c.on ? "settings.contextsSwitchedOn" : "settings.contextsSwitchedOff")}</span>}
                </span>
              </Checkbox>
              <OverflowMenu
                label={t("settings.contextsMore", { name: c.name })}
                items={[{ label: t("settings.contextsRemove"), danger: true, onSelect: () => void save(entries(rows).filter((x) => x.name !== c.name)) }]}
              />
            </li>
          ))}
        </ul>
      )}
      {!adding && error !== null && <p role="alert" className="mt-2 text-xs text-pretty break-words text-pill-bad-fg">{error}</p>}
      {adding && (
        <AddDialog
          busy={busy}
          error={error}
          onAdd={async (name, path) => { if (await save([...entries(rows), { name, path, enabled: true }])) setAdding(false); }}
          onClose={() => (setAdding(false), setError(null))}
        />
      )}
    </Card>
  );
}

/** The Add context Dialog: a name and a folder path; a refusal stays in it. */
function AddDialog({ busy, error, onAdd, onClose }: { busy: boolean; error: string | null; onAdd: (name: string, path: string) => void; onClose: () => void }) {
  const uid = useId();
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const bridge = typeof window.gongbang?.chooseFolder === "function" ? window.gongbang : null;
  /** A chosen path fills the field; Cancel (null) or a failed call leaves it as it was. */
  const choose = async () => {
    const chosen = await bridge?.chooseFolder().catch(() => null);
    if (typeof chosen === "string" && chosen !== "") setPath(chosen);
  };
  return (
    <Dialog
      title={t("settings.contextsAdd")}
      consequence={t("settings.contextsAddConsequence")}
      confirmLabel={t("settings.contextsAdd")}
      confirmDisabled={busy || name.trim() === "" || path.trim() === ""}
      error={error}
      onConfirm={() => onAdd(name.trim(), path.trim())}
      onClose={onClose}
    >
      <Field label={t("settings.contextsName")} htmlFor={`${uid}-name`}>
        <Input id={`${uid}-name`} value={name} onChange={(e) => setName(e.currentTarget.value)} />
      </Field>
      <Field label={t("settings.contextsPath")} htmlFor={`${uid}-path`} help={t("settings.contextsPathHelp")}>
        <div className="flex min-w-0 gap-2">
          <Input id={`${uid}-path`} value={path} onChange={(e) => setPath(e.currentTarget.value)} className="grow" />
          {bridge !== null && (
            <Button variant="secondary" className="shrink-0" disabled={busy} onClick={() => void choose()}>{t("settings.contextsChooseFolder")}</Button>
          )}
        </div>
      </Field>
    </Dialog>
  );
}
