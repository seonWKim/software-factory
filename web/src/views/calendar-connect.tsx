import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { API, type CalendarPluginView, type CalendarView, type Session, postCalendarConnect, useApi } from "../api.js";
import { Button, type ButtonLook } from "../components/ui/button.js";
import { Dialog } from "../components/ui/dialog.js";
import { Field } from "../components/ui/field.js";
import { Input, PASSWORD } from "../components/ui/input.js";
import { BANNER_LINK_CLASS, LINK_CLASS } from "../components/ui/link-style.js";
import { plainError } from "../api/item-commands.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";

// A calendar's sign-in from the dashboard, the one copy of it: Settings' Calendar section (settings-calendar.tsx) connects
// with it, and Reconnect on the Calendar page's failed-sync notice and on the Needs you row runs the same sign-in.

/** The name the page shows for calendar `source`: its plugin's label, else the source name (no read yet, or no such plugin). */
export function calendarLabel(view: CalendarView | undefined, source: string): string {
  return view?.plugins?.find((p) => p.name === source)?.label ?? source;
}

/**
 * The sign-in of calendar plugin `name`: `connect` posts it and opens the consent page the server answers in a new tab.
 * When the server asks for the owner's own client, `dialog` takes the values; they leave the state once sent. Every
 * answer rereads the calendar reads (the section's state and the Calendar page's events). `error` is a refusal, null
 * while `dialog` is open, which shows it itself.
 */
export function useCalendarConnect(name: string, token: string | undefined) {
  const client = useQueryClient();
  const uid = useId();
  /** The values the last connect asked for; null: none asked. */
  const [needs, setNeeds] = useState<string[] | null>(null);
  /** Whether the connect that opened the dialog asked for write access: its confirm asks for the same. */
  const [askedWrite, setAskedWrite] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consent, setConsent] = useState<string | null>(null);

  /** The default sign-in with no argument; the own-client option with `own` (and, from its Dialog, the typed values); `write` asks for write access. */
  const connect = async (own?: { values?: Record<string, string> }, write = false) => {
    if (token === undefined) return;
    setBusy(true);
    setError(null);
    setAskedWrite(write);
    try {
      const r = await postCalendarConnect(token, name, own, write);
      if (!r.ok) return setError(r.error);
      if (r.state === "needs_input") return setNeeds(r.needs);
      setNeeds(null);
      if (r.state === "signing_in") {
        setConsent(r.consent_url);
        window.open(r.consent_url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setError(plainError(err));
    } finally {
      // The typed values never outlive the attempt.
      setValues({});
      setBusy(false);
      await client.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith(API.calendar) });
    }
  };

  const dialog = needs && (
    <Dialog
      title={t("calendar.ownClientTitle", { name })}
      consequence={t("calendar.connectConsequence")}
      confirmLabel={t("calendar.signIn")}
      confirmDisabled={busy || needs.some((n) => !values[n]?.trim())}
      error={error}
      onConfirm={() => void connect({ values: Object.fromEntries(needs.map((n) => [n, values[n] ?? ""])) }, askedWrite)}
      onClose={() => {
        setNeeds(null);
        setValues({});
        setError(null);
      }}
    >
      {needs.map((n) => (
        <Field key={n} label={n} htmlFor={`${uid}-${n}`}>
          <Input id={`${uid}-${n}`} {...PASSWORD} autoComplete="off" spellCheck={false} value={values[n] ?? ""} onChange={(e) => setValues({ ...values, [n]: e.target.value })} />
        </Field>
      ))}
    </Dialog>
  );
  return { busy, error: needs === null ? error : null, clearError: () => setError(null), consent, connect, dialog };
}

/**
 * Reconnect for a connected calendar whose sync failed (the Calendar page's notice, the Needs you row): `button` runs
 * the same sign-in as Settings' Connect (the own-client one in a build with no default client), and `note` says how it
 * goes: waiting for the browser (with the consent page's link, if the browser blocked it), why it failed, or the
 * refusal. It asks for the access the calendar had: write when its stored `write_access` is true, read otherwise, so
 * a calendar that took writes still does after the sign-in. `label`: the name to show for the calendar (the plugin's
 * label; its name until the read answers). Both reads poll, so the notice and the row go by themselves once a sync
 * succeeds. `banner`: the note sits on a Notice and takes its text colour. `button`: the button's size and classes
 * where it is a row's.
 */
export function useReconnect(source: string, { banner = false, button: look = {} }: { banner?: boolean; button?: ButtonLook } = {}): { button: ReactNode; note: ReactNode; label: string } {
  const token = useApi<Session>(API.session, false).data?.csrf_token;
  const view = useApi<CalendarView>(API.calendar).data;
  const plugin = view?.plugins?.find((p) => p.name === source);
  const label = calendarLabel(view, source);
  const { busy, error, consent, connect, dialog } = useCalendarConnect(source, token);
  // A listed calendar with no sign-in of its own here: nothing a button could start.
  if (view && !plugin) return { button: null, note: null, label };
  const waiting = plugin?.attempt?.state === "signing_in";
  return {
    label,
    button: (
      <>
        <Button {...look} data-calendar-reconnect={source} aria-label={t("calendar.reconnectLabel", { name: label })} disabled={busy || waiting || !plugin || !token} onClick={() => void connect(plugin?.default_client ? undefined : {}, plugin?.write_access === true)}>
          {t("calendar.reconnectButton")}
        </Button>
        {dialog}
      </>
    ),
    note: error !== null ? (
      <p role="alert" className={cn("text-xs text-pretty break-words", !banner && "text-pill-bad-fg")}>{error}</p>
    ) : plugin && plugin.attempt?.state !== "connected" ? (
      <SignInState plugin={plugin} consent={consent} banner={banner} />
    ) : null,
  };
}

/** A sign-in this server started that is still open (with the consent page's link) or failed; nothing otherwise. */
export function SignInState({ plugin, consent, banner = false }: { plugin: CalendarPluginView; consent: string | null; banner?: boolean }) {
  const a = plugin.attempt;
  if (a?.state === "signing_in") {
    return (
      <p role="status" className={cn("text-xs text-pretty", !banner && "text-text-2")}>
        {t("calendar.signingIn")}{" "}
        {consent && (
          <a href={consent} target="_blank" rel="noopener noreferrer" className={banner ? BANNER_LINK_CLASS : LINK_CLASS}>
            {t("calendar.openSignIn")}
          </a>
        )}
      </p>
    );
  }
  if (a?.state === "failed") {
    return <p role="alert" className={cn("text-xs text-pretty break-words", !banner && "text-pill-bad-fg")}>{t("calendar.failed", { error: a.error ?? "" })}</p>;
  }
  return null;
}
