import { Fragment, type ReactNode, useId, useState } from "react";
import type { SettingRow } from "../../api.js";
import { Button } from "../../components/ui/button.js";
import { ButtonRow } from "../../components/ui/button-row.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Dialog } from "../../components/ui/dialog.js";
import { Input } from "../../components/ui/input.js";
import { TAG } from "../../components/ui/parts.js";
import { Radio } from "../../components/ui/radio.js";
import { SegmentedControl } from "../../components/ui/segmented-control.js";
import { Select } from "../../components/ui/select.js";
import { Switch } from "../../components/ui/switch.js";
import { Textarea } from "../../components/ui/textarea.js";
import { type MessageKey, en } from "../../i18n/en.js";
import { cn } from "../../lib/cn.js";
import { t } from "../../i18n/index.js";
import { Outcome, StringListControl, useWrite } from "../settings-file-keys.js";
import { HOLD_CHOICE, HOLD_CHOICES, HOLD_MODES, SHORT_OBJECT, type HoldChoice, type HoldDraft, asObject, entries, holdOf, modelSummary, pretty, stringItems, stringOf, summaryOf } from "./values.js";
import { Disclosure } from "../../components/ui/disclosure.js";
import { ModeDialog, type ModeTarget } from "./mode-dialog.js";
import type { PermissionMode } from "../../../../src/shared/stores/permission-mode.js";

const TIERS = ["cheap", "standard", "strong"] as const;
/** permission_mode's values, tightest first (design 08-permissions), with their segment labels; the type keeps them in step with the server's. */
const PERMISSION_SEGMENTS = [
  { id: "ask_all", label: "settings.permissionMode.ask_all", current: "settings.permissionMode.current.ask_all" },
  { id: "ask_irreversible", label: "settings.permissionMode.ask_irreversible", current: "settings.permissionMode.current.ask_irreversible" },
  { id: "full", label: "settings.permissionMode.full", current: "settings.permissionMode.current.full" },
] as const satisfies readonly { id: PermissionMode; label: MessageKey; current: MessageKey }[];
/** message_style (design 04-agents): what it does in one line, and an example. */
const STYLE_HINT = t("settings.styleHint");
const STYLE_EXAMPLE = t("settings.styleExample");

/** A choice value in words: the mode's and the permission mode's labels; null for any other key. */
export function choiceLabel(key: string, value: string): string | null {
  if (key === "mode") return t(value === "auto" ? "settings.modeAuto" : "settings.modeManual");
  const segment = key === "permission_mode" ? PERMISSION_SEGMENTS.find((m) => m.id === value) : undefined;
  return segment ? t(segment.label) : null;
}

/** A run kind's plain name (worker_kinds); an unknown kind reads as itself. */
function runKindLabel(kind: string): string {
  const id = `settings.runKind.${kind}`;
  return id in en ? t(id as MessageKey) : kind;
}

/**
 * A list value in a row (design 09-dashboard-settings, 2026-12-05): its items as chips on one wrapping line, with Edit,
 * which opens the shared Dialog holding the editor (`body`), so the row's height never changes for input. Only the
 * Dialog's Save writes; a refusal stays in the open Dialog.
 */
function ListEditor({ label, items, raw, body, busy, error, onSave, onClose, editing, onEdit }: { label: string; items: readonly string[]; raw: boolean; body: ReactNode; busy: boolean; error: string | null; onSave: () => void; onClose: () => void; editing: boolean; onEdit: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {items.length === 0 ? (
        <span className="text-xs text-text-2">{t("settings.valueNone")}</span>
      ) : (
        <ul data-chips {...(raw ? { "data-raw": "" } : {})} aria-label={label} className="flex flex-wrap gap-1">
          {items.map((item) => (
            <li key={item} className={cn(TAG, "px-1.5 py-0.5 text-xs text-text-1", raw && "font-mono")}>
              {item}
            </li>
          ))}
        </ul>
      )}
      <Button size="sm" variant="secondary" aria-label={t("settings.editLabel", { label })} onClick={onEdit}>
        {t("settings.edit")}
      </Button>
      {editing && (
        <Dialog title={t("settings.editTitle", { label })} confirmLabel={t("settings.save")} confirmDisabled={busy} error={error} onConfirm={onSave} onClose={onClose}>
          {body}
        </Dialog>
      )}
    </div>
  );
}

/** The risk levels `auto_merge_max_tier` takes (design 03-risk), saved as text. */
const RISK_LEVELS = [
  ["0", "settings.tierOption0"],
  ["1", "settings.tierOption1"],
  ["2", "settings.tierOption2"],
  ["3", "settings.tierOption3"],
] as const;

/** The edit control for one value: a number field, a switch, a text field per tier, or JSON. The server's checks decide, and their message shows next to the field. */
export function Editor({ row, label, value, token, project }: { row: SettingRow; label: string; value: string; token: string; project?: string }) {
  const { busy, error, done, write } = useWrite(token);
  // The mode the Mode switch asks to change to, while its confirmation is open.
  const [pendingMode, setPendingMode] = useState<ModeTarget | null>(null);
  // True while the confirmation for the permission mode Never (full) is open.
  const [pendingFull, setPendingFull] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [tiers, setTiers] = useState<Record<string, string> | null>(null);
  const [hold, setHold] = useState<HoldDraft | null>(null);
  const [items, setItems] = useState<string[] | null>(null);
  const uid = useId();
  const target = project === undefined ? {} : { project };
  const save = async (text: string): Promise<boolean> => {
    const ok = await write({ action: "set", key: row.key, value: text, ...target });
    if (ok) {
      setDraft(null);
      setTiers(null);
      setHold(null);
      setItems(null);
    }
    return ok;
  };

  let control;
  if (row.key === "mode") {
    // Auto mode (design 03-risk): on is auto, off is manual, with what that means beside the switch. JSON text, as
    // `factory settings set mode` takes it. A change asks first in ModeDialog; only Confirm writes (design
    // 09-dashboard-settings, 2026-11-22).
    control = (
      <span className="flex items-center gap-2 text-sm">
        <Switch aria-label={label} checked={value === '"auto"'} disabled={busy} onCheckedChange={(next) => setPendingMode(next ? "auto" : "manual")} />
        <span className="text-pretty">{t(value === '"auto"' ? "settings.modeLineAuto" : "settings.modeLineManual")}</span>
        {pendingMode && (
          <ModeDialog
            to={pendingMode}
            busy={busy}
            error={error}
            onConfirm={() => void save(JSON.stringify(pendingMode)).then((ok) => ok && setPendingMode(null))}
            onClose={() => setPendingMode(null)}
          />
        )}
      </span>
    );
  } else if (row.key === "permission_mode") {
    // One segment per mode (design 09-dashboard-settings): a press saves it, except Never (full), which asks first;
    // the server still checks a move toward Full for approve_merge, and its refusal shows in that confirmation.
    const stored = stringOf(value) as PermissionMode;
    control = (
      <div className="space-y-2">
        <SegmentedControl
          label={label}
          options={PERMISSION_SEGMENTS.map((m) => ({ id: m.id, label: t(m.label) }))}
          value={stored}
          onChange={(m) => {
            if (busy || m === stored) return;
            if (m === "full") setPendingFull(true);
            else void save(JSON.stringify(m));
          }}
        />
        {PERMISSION_SEGMENTS.filter((m) => m.id === stored).map((m) => <p key={m.id} className="text-sm text-text-2 text-pretty">{t(m.current)}</p>)}
        {pendingFull && (
          <Dialog
            title={t("settings.permissionMode.confirmTitle")}
            consequence={t("settings.permissionMode.confirmConsequence")}
            confirmLabel={t("settings.permissionMode.confirmSave")}
            confirmDisabled={busy}
            error={error}
            onConfirm={() => void save(JSON.stringify("full")).then((ok) => ok && setPendingFull(false))}
            onClose={() => setPendingFull(false)}
          />
        )}
      </div>
    );
  } else if (row.kind === "boolean") {
    control = <Switch aria-label={label} checked={value === "true"} disabled={busy} onCheckedChange={(next) => void save(String(next))} />;
  } else if (row.kind === "models") {
    const current = asObject(value) ?? {};
    const shown = tiers ?? Object.fromEntries(TIERS.map((t) => [t, typeof current[t] === "string" ? (current[t] as string) : ""]));
    control = (
      // Two columns, tier | 7rem field, so the three fields start at one x; Save in its own row 12px below.
      <form className="space-y-3" onSubmit={(e) => (e.preventDefault(), void save(JSON.stringify(shown)))}>
        <div data-tiers className="grid grid-cols-[max-content_7rem] items-center gap-x-2 gap-y-3">
          {TIERS.map((t) => (
            <Fragment key={t}>
              <label htmlFor={`${uid}-${t}`} className="text-xs text-text-2">
                {t}
              </label>
              <Input id={`${uid}-${t}`} aria-label={`${label} ${t}`} className="w-full tabular-nums" value={shown[t]} onChange={(e) => setTiers({ ...shown, [t]: e.target.value })} />
            </Fragment>
          ))}
        </div>
        <ButtonRow>
          <Button type="submit" variant="secondary" disabled={busy || tiers === null} aria-label={t("settings.saveLabel", { label })}>
            {t("settings.save")}
          </Button>
        </ButtonRow>
      </form>
    );
  } else if (row.key === "hold_policy") {
    const cur = holdOf(value);
    const mode = hold?.mode ?? cur.mode;
    const minutes = hold?.minutes ?? cur.minutes;
    const holdSave = () => void save(JSON.stringify(mode === "hold" ? { mode: "hold" } : mode === "run" ? { mode: "run" } : { mode: "run_after_minutes", minutes: Number(minutes) }));
    control = (
      <form className="flex flex-col items-start gap-2" onSubmit={(e) => (e.preventDefault(), holdSave())}>
        <Select aria-label={label} value={HOLD_CHOICE[mode]} onChange={(e) => setHold({ mode: HOLD_MODES[e.target.value as HoldChoice], minutes })}>
          {HOLD_CHOICES.map((c) => (
            <option key={c} value={c}>
              {t(`settings.hold.${c}`)}
            </option>
          ))}
        </Select>
        {mode === "run_after_minutes" && (
          <label className="flex items-center gap-2 text-xs text-text-2">
            {t("settings.holdMinutes")}
            <Input aria-label={t("settings.holdMinutesLabel", { label })} type="number" className="w-24 tabular-nums" value={minutes} onChange={(e) => setHold({ mode, minutes: e.target.value })} />
          </label>
        )}
        <Button type="submit" variant="secondary" disabled={busy || hold === null} aria-label={t("settings.saveLabel", { label })}>
          {t("settings.save")}
        </Button>
      </form>
    );
  } else if (row.key === "worker_kinds") {
    // A checkbox per known run kind (the built-in default lists them all), in that order, inside the Dialog.
    const known = [...new Set([...stringItems(row.default_value), ...stringItems(value)])];
    const chosen = items ?? stringItems(value);
    const all = known.every((k) => chosen.includes(k));
    control = (
      <ListEditor
        label={label}
        items={all ? [t("settings.runKindsAll")] : stringItems(value).map(runKindLabel)}
        raw={false}
        busy={busy}
        error={error}
        editing={items !== null}
        onEdit={() => setItems(stringItems(value))}
        onClose={() => setItems(null)}
        onSave={() => void save(JSON.stringify(known.filter((k) => chosen.includes(k))))}
        body={
          <fieldset className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
            <legend className="mb-2 text-sm text-pretty text-text-2">{t("settings.runKindsLegend")}</legend>
            {known.map((k) => (
              <Checkbox key={k} checked={chosen.includes(k)} onChange={(e) => setItems(e.target.checked ? [...chosen, k] : chosen.filter((x) => x !== k))}>
                {runKindLabel(k)}
              </Checkbox>
            ))}
          </fieldset>
        }
      />
    );
  } else if (row.kind === "list") {
    // A list of strings: chips in the row; the Dialog edits one text field per item, sent as a JSON array.
    const shown = items ?? stringItems(value);
    control = (
      <ListEditor
        label={label}
        items={stringItems(value)}
        raw
        busy={busy}
        error={error}
        editing={items !== null}
        onEdit={() => setItems(stringItems(value))}
        onClose={() => setItems(null)}
        onSave={() => void save(JSON.stringify(shown.filter((x) => x.trim() !== "")))}
        body={<StringListControl draft={shown} label={label} onChange={setItems} />}
      />
    );
  } else if (row.kind === "text" && row.key === "message_style") {
    // Free text: shown and edited as plain text, sent as a JSON string, as `factory settings set` takes it.
    const shown = draft ?? stringOf(value);
    control = (
      <form className="flex flex-col items-start gap-3" onSubmit={(e) => (e.preventDefault(), void save(JSON.stringify(shown)))}>
        <p className="max-w-md text-xs text-pretty text-text-2">{STYLE_HINT}</p>
        <Textarea aria-label={label} rows={3} className="w-full min-w-48" value={shown} onChange={(e) => setDraft(e.target.value)} />
        <p className="max-w-md text-xs text-pretty text-text-2">{STYLE_EXAMPLE}</p>
        <Button type="submit" variant="secondary" disabled={busy || draft === null} aria-label={t("settings.saveLabel", { label })}>
          {t("settings.save")}
        </Button>
      </form>
    );
  } else if (row.kind === "json") {
    // Pretty-printed, one entry per line; a long value sits behind a summary of its keys so its row stays short.
    const shown = draft ?? pretty(value);
    const lines = shown.split("\n").length;
    const obj = asObject(value);
    const form = (
      <form className="flex flex-col items-start gap-3" onSubmit={(e) => (e.preventDefault(), void save(shown))}>
        <Textarea aria-label={label} rows={Math.min(lines, 16)} spellCheck={false} wrap="off" className="w-full min-w-64 font-mono" value={shown} onChange={(e) => setDraft(e.target.value)} />
        <Button type="submit" variant="secondary" disabled={busy || draft === null} aria-label={t("settings.saveLabel", { label })}>
          {t("settings.save")}
        </Button>
      </form>
    );
    control =
      obj !== null && entries(obj).length > SHORT_OBJECT ? (
        <Disclosure summary={(row.key === "model_by" ? modelSummary(value) : null) !== null ? t("settings.modelSummaryEdit", { line: modelSummary(value) ?? "" }) : summaryOf(obj, "settings.keysSummaryEdit")}>
          <div className="mt-2">{form}</div>
        </Disclosure>
      ) : (
        form
      );
  } else if (row.key === "auto_merge_max_tier") {
    // The risk level (design 09-dashboard-settings, 2026-12-12): one radio per level 0 to 3, so no other value can be
    // entered; a press or an arrow key saves it as text and confirms with the option's words. Never disabled while
    // saving, so focus stays on the chosen radio; the busy guard ignores a press during a save. The API still refuses
    // a value outside 0 to 3.
    control = (
      <div role="radiogroup" aria-label={label} className="flex flex-col gap-2">
        {RISK_LEVELS.map(([level, text]) => (
          // min-h-6: the label is the radio's hit area, held to the 24px target (scripts/responsive/rules.mjs small-target).
          <Radio
            key={level}
            className="min-h-6"
            name={`${uid}-tier`}
            value={level}
            checked={value === level}
            onChange={() => void (!busy && value !== level && write({ action: "set", key: row.key, value: level, ...target }, undefined, t("settings.tierSaved", { level: t(text) })))}
          >
            {t(text)}
          </Radio>
        ))}
      </div>
    );
  } else if (row.kind === "number") {
    // A key with no value (`null`: a spend budget left unset) shows an empty field.
    const shown = draft ?? (value === "null" ? "" : value);
    control = (
      <form className="flex items-center gap-2" onSubmit={(e) => (e.preventDefault(), void save(shown))}>
        {/* step any: a fraction such as 12.50 (a dollar budget) is a valid value; whole-number keys are the server's to check. */}
        <Input aria-label={label} type="number" step="any" className="w-32 tabular-nums" value={shown} onChange={(e) => setDraft(e.target.value)} />
        <Button type="submit" variant="secondary" disabled={busy || draft === null} aria-label={t("settings.saveLabel", { label })}>
          {t("settings.save")}
        </Button>
      </form>
    );
  } else {
    // Text, and the fallback for a kind this page does not know: never a number box.
    const shown = draft ?? stringOf(value);
    control = (
      <form className="flex items-center gap-2" onSubmit={(e) => (e.preventDefault(), void save(JSON.stringify(shown)))}>
        <Input aria-label={label} className="w-48" value={shown} onChange={(e) => setDraft(e.target.value)} />
        <Button type="submit" variant="secondary" disabled={busy || draft === null} aria-label={t("settings.saveLabel", { label })}>
          {t("settings.save")}
        </Button>
      </form>
    );
  }
  return (
    <div>
      {control}
      {/* A Mode or list refusal shows only in its dialog (design 09-dashboard-settings, 2026-12-02 and 2026-12-05). */}
      <Outcome error={row.key === "mode" || row.kind === "list" || (row.key === "permission_mode" && pendingFull) ? null : error} done={done} />
    </div>
  );
}
