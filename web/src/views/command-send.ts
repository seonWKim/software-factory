import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { API, type CommandReply, type ItemCommand, type ItemDetail, type ItemRow, POLL_MS, type RequestState, type Session, getJson, mergeInFlight, plainRefusal, postCommand, useApi } from "../api.js";
import type { RefusalCode } from "../../../src/shared/commands.js";
import { t } from "../i18n/index.js";

// The send hook and outcome helpers of the item commands (design 09-dashboard-item-commands), shared by the item
// commands (item-commands.tsx) and the Merge and Restart buttons (merge-button.tsx).

// The same shape as command-box.tsx's Outcome; not imported, so tests/ (tsconfig.test.json, no JSX) can type-check this file.
type Outcome = { tone: "error" | "status"; text: string } | null;

/**
 * What this page did with a command since it loaded: the request it sent (with the row's `label` when the server
 * applied it at once, or the `refusal` it answered with), or the error its send got.
 */
export type LocalSend = { seq: number; label?: string | null; refusal?: string | null; refusal_code?: RefusalCode | null } | { error: string };

/** The text beside a button the viewer's grants do not allow: the controller's reason, in plain words. */
export function notAllowed(c: ItemCommand): Outcome {
  return { tone: "status", text: plainRefusal(c.reason_code ?? "not_allowed", c.reason) };
}

/**
 * The outcome of the item's latest request for `command`: its refusal, "sent" while not handled, else "Done".
 * A send from this page wins until a reply as new as it arrives; a failed send shows its error.
 */
export function commandOutcome(replies: readonly CommandReply[], command: string, local?: LocalSend): Outcome {
  if (local && "error" in local) return { tone: "error", text: local.error };
  const latest = replies.filter((r) => r.command === command).reduce<CommandReply | null>((a, r) => (a && a.seq > r.seq ? a : r), null);
  if (local?.refusal && (!latest || latest.seq <= local.seq)) return { tone: "error", text: plainRefusal(local.refusal_code, local.refusal) };
  // Applied at once: its label until a newer request's reply, or a refusal of this one, arrives.
  if (local?.label && (!latest || latest.seq <= local.seq) && !latest?.refusal) return { tone: "status", text: local.label };
  if (local && (!latest || latest.seq < local.seq)) return { tone: "status", text: t("commands.sent") };
  if (!latest) return null;
  if (latest.refusal) return { tone: "error", text: plainRefusal(latest.refusal_code, latest.refusal) };
  return { tone: "status", text: latest.handled_at === null ? t("commands.sent") : t("commands.done") };
}

/**
 * The one command of `names` whose outcome the item says: the last one pressed, so an earlier refusal never stands
 * beside a later command's "sent". A send that failed has no seq and is the last press (useCommandSend drops it on the
 * next one); undefined when none was sent.
 */
export function lastPressed(names: readonly string[], replies: readonly CommandReply[], local: Readonly<Record<string, LocalSend>>): string | undefined {
  const at = (name: string): number => {
    const l = local[name];
    return l && "error" in l ? Infinity : Math.max(l?.seq ?? -1, ...replies.filter((r) => r.command === name).map((r) => r.seq));
  };
  return names.filter((n) => at(n) >= 0).reduce<string | undefined>((a, n) => (a === undefined || at(n) > at(a) ? n : a), undefined);
}

/** Whether `outcome` is the "sent" state: a request queued, its reply not here yet. */
export const awaitsReply = (outcome: Outcome): boolean => outcome?.tone === "status" && outcome.text === t("commands.sent");

/** Whether a send failed or was refused: its words stand until the next press. */
const failed = (l: LocalSend): boolean => "error" in l || !!l.refusal;

/** Whether a send is stored and the page has not read how the controller answered it. */
const unanswered = (l: LocalSend): l is { seq: number } => "seq" in l && !l.label && !l.refusal;

/** Item `id`'s stored requests, read every POLL_MS while `on` (a send has no answer yet); the item page's own query. */
export function useReplies(id: string, on: boolean): readonly CommandReply[] | undefined {
  return useQuery({ queryKey: [API.item(id)], queryFn: () => getJson<ItemDetail>(API.item(id)), enabled: on, refetchInterval: on ? POLL_MS : false }).data?.replies;
}

/** The controller's answer to send `l` among `replies`: its refusal (null: applied); undefined while there is none. */
export function answerTo(l: LocalSend, replies: readonly CommandReply[] | undefined): { refusal: string | null; refusal_code: RefusalCode | null } | undefined {
  if (!unanswered(l)) return undefined;
  const r = replies?.find((x) => x.seq === l.seq);
  return r && (r.refusal !== null || r.handled_at !== null) ? { refusal: r.refusal, refusal_code: r.refusal_code ?? null } : undefined;
}

/** The fields of the item's row and page that a request's state changes; a Merge under way also turns its button. */
function statePatch(s: RequestState): Partial<ItemRow> {
  const fields = { stage: s.stage, blocked_on: s.blocked_on, blocked_reason: s.blocked_reason };
  const merge = { enabled: false, reason: s.label };
  return mergeInFlight(merge) ? { ...fields, merge } : fields;
}

/**
 * Sending app commands for item `id`: `send` posts one with the session's token, keeps what this page did with each
 * command (`local`), merges the item's new state from the response (Approve, Merge) into the item and list queries at
 * once, then re-reads them. A send the controller answers later (every other command) reads the item until that answer
 * (design 09-dashboard-item-commands, 2026-12-12): a refusal joins `local`, so the row or the card says it, and an
 * applied one leaves `local` once the lists are read again, so its control shows the item as it now is. A press takes
 * the words of an earlier failed or refused one away. `on`: commands
 * are on for this page's session.
 */
export function useCommandSend(id: string) {
  const client = useQueryClient();
  const session = useApi<Session>(API.session, false);
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<Record<string, LocalSend>>({});
  const token = session.data?.csrf_token;
  const reread = () => Promise.all([client.invalidateQueries({ queryKey: [API.item(id)] }), client.invalidateQueries({ queryKey: [API.items] })]);
  const replies = useReplies(id, Object.values(local).some(unanswered));
  useEffect(() => {
    for (const [key, l] of Object.entries(local)) {
      const answer = answerTo(l, replies);
      if (!answer) continue;
      const settle = (to: LocalSend | null) => setLocal((m) => {
        if (m[key] !== l) return m;
        const { [key]: _answered, ...rest } = m;
        return to ? { ...rest, [key]: to } : rest;
      });
      if (answer.refusal !== null) settle({ ...l, refusal: answer.refusal, refusal_code: answer.refusal_code });
      else void reread().then(() => settle(null));
    }
  }, [replies, local]);
  const send = async (command: string, note: string, proposal?: string): Promise<boolean> => {
    if (!token) return false;
    setBusy(true);
    setLocal((m) => Object.fromEntries(Object.entries(m).filter(([, l]) => !failed(l))));
    // A proposal's Confirm all or Cancel is kept under the proposal's ID, every other send under its command.
    const key = proposal ?? command;
    try {
      const r = await postCommand(token, id, command, note, proposal);
      setLocal((m) => ({ ...m, [key]: r.ok ? { seq: r.seq, label: r.state?.label ?? null, refusal: r.refusal ?? null, refusal_code: r.refusal_code ?? null } : { error: r.error } }));
      if (r.ok && r.state) {
        const patch = statePatch(r.state);
        client.setQueryData<ItemDetail>([API.item(id)], (old) => (old ? { ...old, item: { ...old.item, ...patch } } : old));
        client.setQueriesData<{ items?: ItemRow[] }>({ predicate: (q) => String(q.queryKey[0]).startsWith(API.items) }, (old) =>
          Array.isArray(old?.items) ? { ...old, items: old.items.map((row) => (row.id === id ? { ...row, ...patch } : row)) } : old);
      }
      if (r.ok) await reread();
      return r.ok;
    } catch (err) {
      setLocal((m) => ({ ...m, [key]: { error: err instanceof Error ? err.message : String(err) } }));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { session, on: !!token && session.data?.commands_enabled === true, busy, local, send };
}
