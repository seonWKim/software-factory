import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useApi } from "../api.js";
import { postSettings } from "../api/settings.js";
import { type DaySourcesOutput, dayClear, dayPair, dayRecent, daySelectSource, daySetSource, settingsRead, settingsSetStepsHosts, settingsStepsHosts } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { Card, CardSection } from "../components/ui/card.js";
import { CopyText } from "../components/ui/copy.js";
import { Dialog } from "../components/ui/dialog.js";
import { KeyValue } from "../components/ui/key-value.js";
import { ListRow, ROW_TITLE } from "../components/ui/list-row.js";
import { Field } from "../components/ui/field.js";
import { Input } from "../components/ui/input.js";
import { OverflowMenu } from "../components/ui/menu.js";
import { EmptyState } from "../components/ui/notice.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { SegmentedControl } from "../components/ui/segmented-control.js";
import { Switch } from "../components/ui/switch.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { When, useNow } from "./common.js";
import { RawDetails } from "./display.js";
import { SETTINGS_INTRO, SETTINGS_ROW, SETTINGS_ROWS } from "./settings/rows.js";
import { IntegrationSwitch } from "./settings/integrations.js";
import { withNodes } from "./standing.js";

// The Settings page's Activity section (design 08-activity, 09-dashboard-settings), on the Integrations tab after
// Contexts: the paired activity sources from day.sources (GET /api/v1/activity/sources, read once, re-read after each
// write). Each row shows the source's name, when it was paired and when it last posted, and a Switch that calls
// day.set-source. Pair (secondary: Contexts' Add is the page's one primary Button) opens a Dialog whose confirm calls
// day.pair and then shows the new token once. The skip and allow lists are read-only: they are set in the config file.
// Recent activity lists the 20 newest stored events from day.recent (GET /api/v1/activity/events), each a ListRow
// with its title, host and time, or an EmptyState. Sites where steps are recorded lists the owner's opt-in hosts from
// settings.steps-hosts (empty by default: an EmptyState), each a ListRow whose OverflowMenu holds Remove, a refusal under the row; Add host opens a Dialog;
// both write the whole new list through settings.set-steps-hosts. A SegmentedControl above it (Only listed sites, All
// sites) reads the activity.steps_scope row of settingsRead (no row: listed) and writes it through postSettings; with
// All sites the hint, the list and Add host are hidden and one line says every site is recorded but the skip list. Clear activity, at the card's end, opens a danger Dialog whose
// confirm calls day.clear; a clear then reads day.recent again.

const URL = "/api/v1/activity/sources";
/** How many stored events Recent activity shows. */
const RECENT = 20;

/** A write's refusal: the server's text, else a plain retry line. */
const refusal = (r: { value: { error?: string } }) => r.value.error ?? t("settings.activityFailed");
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ActivitySection({ token }: { token: string }) {
  const view = useApi<DaySourcesOutput>(URL, false);
  const recent = useQuery({ queryKey: ["day", "recent", RECENT], queryFn: () => dayRecent({ limit: RECENT }) });
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState<number | null>(null);
  const [applying, setApplying] = useState(false);
  const settings = useQuery({ queryKey: ["settings", "read"], queryFn: () => settingsRead({}) });
  if (view.isError) return <ErrorNote error={view.error} />;
  if (!view.data) return <Loading rows={1} label="loading.settings" onRetry={() => void view.refetch()} />;
  const sources = view.data.sources ?? [];
  const skip = view.data.skip_hosts ?? [];
  const allow = view.data.allow_hosts ?? [];
  const selected = view.data.selected ?? null;
  const available = view.data.available ?? [];
  const row = settings.data?.integrations?.find((i) => i.kind === "activity_source");
  const locked = row?.source === "config" && row?.plugin !== "none";

  /** Turns `source` on (null: off); a refusal shows in the error line, an applying answer until the list is read again. */
  const select = async (source: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const r = await daySelectSource(token, { source });
      if (!r.ok) setError(refusal(r));
      else if ((r.value as { applying?: boolean }).applying === true) setApplying(true);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
      await view.refetch();
      setApplying(false);
    }
  };

  const toggle = async (source: string, enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await daySetSource(token, { source, enabled });
      if (!r.ok) setError(refusal(r));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
      void view.refetch();
    }
  };

  return (
    <Card
      id="activity"
      title={t("settings.activityTitle")}
      count={sources.length}
      action={
        <span className="flex items-center gap-2">
          {selected === null && <span className="text-xs text-text-2">{t("settings.activityTurnOnFirst")}</span>}
          <Button variant="secondary" disabled={busy || selected === null} onClick={() => setPairing(true)}>{t("settings.activityPair")}</Button>
        </span>
      }
    >
      <p className={SETTINGS_INTRO}>{t("settings.activityHint")}</p>
      {available.length > 0 && (
        <ul className={SETTINGS_ROWS}>
          {available.map((name) => (
            <li key={name} data-available={name} className={cn(SETTINGS_ROW, "flex flex-wrap items-center gap-2")}>
              <IntegrationSwitch kind="activity_source" name={name} on={name === selected} readOnly={locked} busy={busy} onChange={() => void select(name === selected ? null : name)} />
              <span className="font-medium">{t("settings.activitySwitch", { name })}</span>
              {locked && <span className="text-xs text-pretty text-text-2">{t("settings.integrationFromConfig")}</span>}
            </li>
          ))}
        </ul>
      )}
      {applying && <p role="status" className="mt-2 text-xs text-text-2">{t("settings.activityApplying")}</p>}
      {sources.length === 0 ? (
        <p className="text-sm text-text-2">{t("settings.activityNone")}</p>
      ) : (
        <ul className={SETTINGS_ROWS}>
          {sources.map((s) => (
            <li key={s.source} data-source={s.source} className={cn(SETTINGS_ROW, "flex items-center gap-2")}>
              <span className="flex min-w-0 grow flex-col">
                <span className="font-medium">{s.source}</span>
                <span className="text-xs text-text-2">
                  <When at={s.paired_at} now={now} label="settings.activityPaired" />
                  {" · "}
                  {s.last_event_at ? <When at={s.last_event_at} now={now} label="settings.activityLastEvent" /> : t("settings.activityNoEvent")}
                </span>
              </span>
              <span aria-hidden className="text-xs text-text-2">{t("settings.activityPause")}</span>
              <Switch
                checked={s.enabled}
                disabled={busy}
                aria-label={t("settings.activityPauseLabel", { name: s.source })}
                onCheckedChange={(next) => void toggle(s.source, next)}
              />
            </li>
          ))}
        </ul>
      )}
      {error !== null && <p role="alert" className="mt-2 text-xs text-pretty break-words text-pill-bad-fg">{error}</p>}
      <KeyValue
        data-activity-lists
        className="mt-4"
        items={[
          { key: "skip", term: t("settings.activitySkip"), value: skip.length > 0 ? skip.join(", ") : t("settings.activitySkipNone") },
          { key: "allow", term: t("settings.activityAllow"), value: allow.length > 0 ? allow.join(", ") : t("settings.activityAllowAll") },
        ]}
      />
      <p className="mt-2 text-xs text-text-2">{t("settings.activityListsHint")}</p>
      <RawDetails>{withNodes("settings.activityListsKeys", { skip: <code>{"activity.skip_hosts"}</code>, allow: <code>{"activity.allow_hosts"}</code> })}</RawDetails>
      <StepsHosts token={token} />
      <RecentEvents events={recent.data?.events} error={recent.error} now={now} onRetry={() => void recent.refetch()} />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="danger" onClick={() => (setCleared(null), setClearing(true))}>{t("settings.activityClear")}</Button>
        {cleared !== null && <span role="status" className="text-xs text-text-2">{t("settings.activityCleared", { n: cleared })}</span>}
      </div>
      {pairing && <PairDialog token={token} onClose={() => (setPairing(false), void view.refetch())} />}
      {clearing && (
        <ClearDialog
          token={token}
          onCleared={(n) => (setCleared(n), setClearing(false), void view.refetch(), void recent.refetch())}
          onClose={() => setClearing(false)}
        />
      )}
    </Card>
  );
}

type Event = { seq: number; host: string; title: string; at: string };

/** Recent activity: the stored events, newest first, each its title over its host and time; an EmptyState when none. */
function RecentEvents({ events, error, now, onRetry }: { events: Event[] | undefined; error: Error | null; now: number; onRetry: () => void }) {
  return (
    <CardSection title={t("settings.activityRecent")} count={events?.length}>
      <div data-activity-events>
        {error ? <ErrorNote error={error} /> : !events ? <Loading rows={2} label="loading.settings" onRetry={onRetry} /> : events.length === 0 ? (
          <EmptyState title={t("settings.activityRecentNone")} description={t("settings.activityRecentNoneHint")} />
        ) : (
          <ul className={SETTINGS_ROWS}>
            {events.map((e) => (
              <ListRow
                key={e.seq}
                className={cn("px-0", SETTINGS_ROW)}
                title={<span className={ROW_TITLE} title={e.title || e.host}>{e.title || e.host}</span>}
                details={<><span className="min-w-0 truncate">{e.host}</span><When at={e.at} now={now} /></>}
              />
            ))}
          </ul>
        )}
      </div>
    </CardSection>
  );
}

type Scope = "listed" | "all";
const SCOPE_KEY = "activity.steps_scope";
/** The stored scope: the row's JSON text, else listed. */
function scopeOf(rows: { [key: string]: unknown }[] | undefined): Scope {
  const raw = rows?.find((r) => r.key === SCOPE_KEY)?.value;
  let v: unknown = raw;
  try {
    v = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    // plain text, not JSON
  }
  return v === "all" ? "all" : "listed";
}

/** Sites where steps are recorded: the opt-in hosts, each a ListRow with Remove in its OverflowMenu, and Add host in a Dialog. */
function StepsHosts({ token }: { token: string }) {
  const view = useQuery({ queryKey: ["settings", "steps-hosts"], queryFn: () => settingsStepsHosts({}) });
  const [busy, setBusy] = useState(false);
  /** The last refusal and what it answered: a removed host's row shows it, Add host's Dialog shows `add`'s. */
  const [refused, setRefused] = useState<{ on: string; error: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const hosts = view.data?.hosts;
  const settings = useQuery({ queryKey: ["settings", "read"], queryFn: () => settingsRead({}) });
  const scope = scopeOf(settings.data?.keys);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const chooseScope = async (next: Scope) => {
    setBusy(true);
    setScopeError(null);
    try {
      const r = await postSettings(token, { action: "set", key: SCOPE_KEY, value: JSON.stringify(next) });
      if (!r.ok) setScopeError(r.error);
      else await settings.refetch();
    } catch (err) {
      setScopeError(message(err));
    } finally {
      setBusy(false);
    }
  };
  /** Writes the whole list for `on` (a removed host, or "add"); answers whether it was stored, a refusal kept for `on`. */
  const write = async (next: string[], on: string) => {
    setBusy(true);
    setRefused(null);
    try {
      const r = await settingsSetStepsHosts(token, { hosts: next });
      if (!r.ok) return (setRefused({ on, error: refusal(r) }), false);
      void view.refetch();
      return true;
    } catch (err) {
      return (setRefused({ on, error: message(err) }), false);
    } finally {
      setBusy(false);
    }
  };
  const errorOn = (on: string) => (refused?.on === on ? refused.error : null);
  const all = scope === "all";
  return (
    <>
    <SegmentedControl<Scope>
      label={t("settings.stepsScope")}
      options={[{ id: "listed", label: t("settings.stepsScopeListed") }, { id: "all", label: t("settings.stepsScopeAll") }]}
      value={scope}
      onChange={(next) => next !== scope && !busy && void chooseScope(next)}
      className="mt-4"
    />
    {scopeError !== null && <p role="alert" className="mt-2 text-xs text-pretty break-words text-pill-bad-fg">{scopeError}</p>}
    <CardSection
      title={t("settings.stepsTitle")}
      count={all ? undefined : hosts?.length}
      action={all ? undefined : <Button variant="secondary" disabled={busy || !hosts} onClick={() => (setRefused(null), setAdding(true))}>{t("settings.stepsAdd")}</Button>}
    >
      {all && <p data-steps-all className={SETTINGS_INTRO}>{t("settings.stepsAllLine")}</p>}
      {!all && <p className={SETTINGS_INTRO}>{t("settings.stepsHint")}</p>}
      {!all && <div data-steps-hosts>
        {view.error ? <ErrorNote error={view.error} /> : !hosts ? <Loading rows={1} label="loading.settings" onRetry={() => void view.refetch()} /> : hosts.length === 0 ? (
          <EmptyState title={t("settings.stepsNone")} />
        ) : (
          <ul className={SETTINGS_ROWS}>
            {hosts.map((h) => (
              <ListRow
                key={h}
                data-steps-host={h}
                className={cn("px-0", SETTINGS_ROW)}
                title={<span className={ROW_TITLE} title={h}>{h}</span>}
                menu={<OverflowMenu label={t("settings.stepsMenu", { host: h })} items={[{ label: t("settings.stepsRemove"), danger: true, disabled: busy, onSelect: () => void write(hosts.filter((x) => x !== h), h) }]} />}
              >
                {errorOn(h) !== null && <p role="alert" className="text-xs text-pretty break-words text-pill-bad-fg">{errorOn(h)}</p>}
              </ListRow>
            ))}
          </ul>
        )}
      </div>}
      {adding && hosts && !all && (
        <AddHostDialog
          busy={busy}
          error={errorOn(ADD)}
          onAdd={(host) => void write([...hosts, host], ADD).then((ok) => ok && setAdding(false))}
          onClose={() => (setRefused(null), setAdding(false))}
        />
      )}
    </CardSection>
    </>
  );
}

/** The refusal key for Add host's write; no host name contains a space. */
const ADD = "add host";

/** Add host: one host name; a refusal stays in the Dialog. */
function AddHostDialog({ busy, error, onAdd, onClose }: { busy: boolean; error: string | null; onAdd: (host: string) => void; onClose: () => void }) {
  const uid = useId();
  const [host, setHost] = useState("");
  return (
    <Dialog
      title={t("settings.stepsAdd")}
      consequence={t("settings.stepsAddConsequence")}
      confirmLabel={t("settings.stepsAdd")}
      confirmDisabled={busy || host.trim() === ""}
      error={error}
      onConfirm={() => onAdd(host.trim())}
      onClose={onClose}
    >
      <Field label={t("settings.stepsHost")} htmlFor={`${uid}-host`} help={t("settings.stepsHostHelp")}>
        <Input id={`${uid}-host`} value={host} onChange={(e) => setHost(e.currentTarget.value)} />
      </Field>
    </Dialog>
  );
}

/** Pair: confirm makes a new token, which then shows once; closing drops it from state. */
function PairDialog({ token, onClose }: { token: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paired, setPaired] = useState<{ source: string; token: string } | null>(null);
  const close = () => (setPaired(null), onClose());
  const pair = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await dayPair(token, {});
      if (r.ok) setPaired({ source: r.value.source, token: r.value.token });
      else setError(refusal(r));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  if (paired) {
    return (
      <Dialog title={t("settings.activityPairTitle")} confirmLabel={t("settings.activityPairDone")} cancelLabel={t("common.close")} onConfirm={close} onClose={close}>
        <p className="text-sm">{t("settings.activityPairToken", { name: paired.source })}</p>
        <CopyText value={paired.token} what={t("settings.activityPairTokenWhat")} />
        <p className="text-sm text-text-2">{t("settings.activityPairOnce")}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      title={t("settings.activityPairTitle")}
      consequence={t("settings.activityPairConsequence")}
      confirmLabel={t("settings.activityPair")}
      confirmDisabled={busy}
      error={error}
      onConfirm={() => void pair()}
      onClose={close}
    />
  );
}

/** Clear activity: a danger confirm that calls day.clear; a refusal stays in the Dialog. */
function ClearDialog({ token, onCleared, onClose }: { token: string; onCleared: (n: number) => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await dayClear(token, {});
      if (r.ok) onCleared(r.value.cleared);
      else setError(refusal(r));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t("settings.activityClearTitle")}
      consequence={t("settings.activityClearConsequence")}
      confirmLabel={t("settings.activityClear")}
      confirmDisabled={busy}
      danger
      error={error}
      onConfirm={() => void clear()}
      onClose={onClose}
    />
  );
}
