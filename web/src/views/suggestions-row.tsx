import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type SuggestionsAnswerInput, type SuggestionsListOutput, suggestionsAnswer } from "../api/generated.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Clamp } from "../components/ui/clamp.js";
import { Dialog } from "../components/ui/dialog.js";
import { Disclosure } from "../components/ui/disclosure.js";
import { Field } from "../components/ui/field.js";
import { ListRow, ROW_TITLE } from "../components/ui/list-row.js";
import { Textarea } from "../components/ui/textarea.js";
import type { MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { localDateTime, relativeTime } from "../lib/format.js";

// One row of the Suggestions tab (design 09-dashboard-suggestions): the kind as a Badge, the title, a short body in
// Clamp and the evidence in a Disclosure. A new one shows Accept (primary) and Dismiss (secondary) side by side; Dismiss
// opens a Dialog (the row keeps its height) with an optional reason. Both send suggestions.answer with the CSRF token. A
// refusal shows on its own line under the row's content, or in the Dialog for Dismiss, which stays open.

export type SuggestionRow = SuggestionsListOutput["suggestions"][number];

/** The list's query key: useApi keys a read by its URL. */
export const SUGGESTIONS_KEY = "/api/v1/suggestions";

const KINDS: Readonly<Record<SuggestionRow["kind"], MessageKey>> = { automate: "suggestions.kind.automate", feedback: "suggestions.kind.feedback", link: "suggestions.kind.link", skill: "suggestions.kind.skill", plugin: "suggestions.kind.plugin", rule: "suggestions.kind.rule" };
const LEVEL: Readonly<Record<SuggestionRow["kind"], string>> = { automate: "neutral", feedback: "neutral", link: "neutral", skill: "info", plugin: "info", rule: "warn" };
/** One-line legend for the kind Badge's title, by kind. The other kinds have none yet. */
const LEGENDS = { automate: "suggestions.kindLegend.automate", feedback: "suggestions.kindLegend.feedback", link: "suggestions.kindLegend.link" } as const satisfies Partial<Record<SuggestionRow["kind"], MessageKey>>;
/** What Accept does today, by kind: the line under an open row. The other kinds say nothing yet. */
const OUTCOMES = { automate: "suggestions.outcome.automate", feedback: "suggestions.outcome.feedback", link: "suggestions.outcome.link" } as const satisfies Partial<Record<SuggestionRow["kind"], MessageKey>>;
const STATES: Readonly<Record<Exclude<SuggestionRow["state"], "new">, MessageKey>> = { accepted: "suggestions.state.accepted", dismissed: "suggestions.state.dismissed", became: "suggestions.state.became" };

/** What an answered suggestion became, from its kind and state; null for new and dismissed. The schedule ID follows
 * scheduleIdOf in src/core/suggestion-accept.ts. The list carries no rule candidate ID. */
function madeLine(s: SuggestionRow): string | null {
  if (s.state === "became") return s.kind === "automate" ? t("suggestions.made.schedule", { id: `suggestion-${s.id}` }) : s.kind === "rule" ? t("suggestions.made.rule") : null;
  if (s.state !== "accepted") return null;
  return s.kind === "skill" || s.kind === "plugin" ? t("suggestions.made.noPath") : s.kind === "rule" ? t("suggestions.made.noLedger") : t("suggestions.made.recorded");
}

export function SuggestionItem({ s, token }: { s: SuggestionRow; token: string | null }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Sends the answer; true when the store took it, false with the refusal shown where `show` puts it. */
  const answer = async (input: Omit<SuggestionsAnswerInput, "id">, show: (message: string) => void): Promise<boolean> => {
    if (token === null) return false;
    setBusy(true);
    setNote(null);
    try {
      const r = await suggestionsAnswer(token, { id: s.id, ...input });
      if (!r.ok) {
        show(t("suggestions.failed", { error: r.value.error ?? String(r.status) }));
        return false;
      }
      if (!r.value.answered) setNote(t("suggestions.answeredAlready"));
      await client.invalidateQueries({ queryKey: [SUGGESTIONS_KEY] });
      return true;
    } catch (err) {
      show(t("suggestions.failed", { error: err instanceof Error ? err.message : String(err) }));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const open = s.state === "new";
  return (
    <ListRow
      data-suggestion={s.id}
      className="max-sm:p-2"
      title={<p data-raw className={`${ROW_TITLE} font-medium`} title={s.title}>{s.title}</p>}
      details={
        <>
          <span {...(s.kind in LEGENDS && { title: t(LEGENDS[s.kind as keyof typeof LEGENDS]) })}><Badge level={LEVEL[s.kind]}>{t(KINDS[s.kind])}</Badge></span>
          {!open && <Badge level={s.state === "accepted" ? "ok" : "neutral"}>{t(STATES[s.state as Exclude<SuggestionRow["state"], "new">])}</Badge>}
          <span title={localDateTime(s.created_at)}>{relativeTime(s.created_at, Date.now())}</span>
        </>
      }
      action={
        open && (
          <ButtonRow>
            <Button size="sm" disabled={busy || token === null} aria-label={t("suggestions.dismissFor", { title: s.title })} onClick={() => { setError(null); setAsking(true); }}>{t("suggestions.dismiss")}</Button>
            <Button variant="primary" size="sm" disabled={busy || token === null} aria-label={t("suggestions.acceptFor", { title: s.title })} onClick={() => void answer({ answer: "accept" }, setNote)}>{t("suggestions.accept")}</Button>
          </ButtonRow>
        )
      }
    >
      <Clamp data-raw className="text-sm">{s.body}</Clamp>
      {open && s.kind in OUTCOMES && <p className="text-xs text-pretty text-text-2">{t(OUTCOMES[s.kind as keyof typeof OUTCOMES])}</p>}
      <Disclosure summary={t("suggestions.evidence")}>
        <p data-raw className="text-xs text-pretty wrap-anywhere text-text-2">{s.evidence}</p>
      </Disclosure>
      {madeLine(s) && <p data-made className="text-xs text-pretty wrap-anywhere text-text-2">{madeLine(s)}</p>}
      {!open && s.answer_reason && <p data-raw className="text-xs text-pretty wrap-anywhere text-text-2">{t("suggestions.reasonSaid", { reason: s.answer_reason })}</p>}
      {open && token === null && <p className="text-xs text-pretty text-text-2">{t("suggestions.noAnswer")}</p>}
      {note && <p role="alert" className="text-xs text-pretty break-words text-text-2">{note}</p>}
      {asking && (
        <Dialog
          title={t("suggestions.dismissTitle", { title: s.title })}
          consequence={t("suggestions.dismissConsequence")}
          confirmLabel={t("suggestions.dismiss")}
          confirmDisabled={busy}
          error={error}
          onConfirm={() => void answer({ answer: "dismiss", ...(reason.trim() && { reason: reason.trim() }) }, setError).then((done) => done && setAsking(false))}
          onClose={() => setAsking(false)}
        >
          <Field label={t("suggestions.reasonLabel")} htmlFor={`reason-${s.id}`} help={t("suggestions.reasonHelp")}>
            <Textarea id={`reason-${s.id}`} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </Dialog>
      )}
    </ListRow>
  );
}
